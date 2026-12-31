import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {baseline} from './baseline.mjs'
import {policy} from './health.mjs'

export const origin='http://127.0.0.1:18081'

export async function checkFixture(){
  const env=process.env
  assert.equal(env.HAWKEYE_MAC_FIXTURE,'1')
  assert.equal(env.HAWKEYE_ADDR,'127.0.0.1:18081')
  assert.equal(env.HAWKEYE_AI_MODE,'off')
  assert.equal(env.DING_WEBHOOK,'')
  assert.equal(env.HAWKEYE_ARMED_HOURS,'always')
  assert.match(process.cwd(),/^\/private\/tmp\/hk-suite\.[\w]+$/)
  assert.equal(env.HAWKEYE_DSN,'root@unix('+process.cwd()+'/sql.sock)/stage_ci?parseTime=true&loc=UTC')
  const model=await readFile(new URL('../../web/vision/yolov8n.onnx',import.meta.url))
  assert.equal(createHash('sha256').update(model).digest('hex'),baseline.modelSHA256)
}

// Install before camera.mjs. Only the synthetic canvas can supply frames.
// A fault can suppress a single real Worker reply without pausing the video.
function fixture({width,height,sourceHz,shade}){
  let online=true
  Object.defineProperty(navigator,'onLine',{get:()=>online})
  window.setOnline=value=>{
    online=value
    window.dispatchEvent(new Event(value?'online':'offline'))
  }
  const canvas=document.createElement('canvas')
  canvas.width=width
  canvas.height=height
  const ctx=canvas.getContext('2d')
  ctx.fillStyle='rgb('+[shade,shade,shade].join(',')+')'
  const paint=()=>{if(!window.freeze)ctx.fillRect(0,0,width,height)}
  paint()
  setInterval(paint,1000/sourceHz)
  navigator.mediaDevices.getUserMedia=async()=>canvas.captureStream(sourceHz)
  window.Worker=class extends Worker{
    constructor(...args){
      super(...args)
      this.addEventListener('message',event=>{
        if(window.block&&event.data.boxes)event.stopImmediatePropagation()
      })
    }
  }
}

export async function cameraContext(browser){
  const context=await browser.newContext({permissions:[],serviceWorkers:'block'})
  context.setDefaultTimeout(12000)
  await context.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort())
  return context
}

export async function loginCamera(context){
  const login=await context.request.post(origin+'/login',{maxRedirects:0,
    data:{username:'testadmin',password:process.env.ADMIN_PASS}})
  assert.equal(login.status(),200)
}

export async function openPages(browser){
  const context=await cameraContext(browser)
  await loginCamera(context)
  const loginMs=Date.now()
  const desk=await context.newPage()
  await desk.goto(origin+'/app')
  await desk.waitForSelector('#live.online')
  const camera=await openCamera(context,'HEALTH-CAMERA')
  return {context,desk,camera,loginMs}
}

export async function openCamera(context,device,prepare){
  const camera=await context.newPage()
  await camera.addInitScript(fixture,baseline.sampling)
  await camera.goto(origin+'/camera?id='+encodeURIComponent(device))
  await camera.evaluate(async()=>{
    const {cameraDiagnostics,sampleEvents}=await import('/vision/camera.mjs')
    const counts={accepted:0,failed:0,stale:0,interrupted:0}
    let detectorMs=null,modelMs=null
    sampleEvents.addEventListener('sample',({detail:r})=>{
      counts[r.status]++
      if(r.status==='accepted'){
        detectorMs=r.resultMs-r.detectMs
        modelMs=r.modelMs
      }
    })
    window.snapshot=()=>({...cameraDiagnostics(),...counts,detectorMs,modelMs,hidden:Number(document.hidden)})
  })
  await camera.locator('#strict').check()
  await camera.locator('#dwell').selectOption('3')
  await camera.locator('#zone').selectOption('right')
  if(prepare)await prepare(camera)
  await camera.locator('#start').click()
  await camera.waitForFunction(warmup=>window.snapshot().accepted>=warmup,baseline.sampling.warmup)
  return camera
}

// Only the synthetic device database exists in each isolated context.
export async function queuedEvidence(camera){
  return camera.evaluate(async()=>{
    const names=await indexedDB.databases()
    if(names.length!==1)throw Error('expected one device queue')
    const read=req=>new Promise((resolve,reject)=>{
      req.onsuccess=()=>resolve(req.result)
      req.onerror=()=>reject(req.error)
    })
    const db=await read(indexedDB.open(names[0].name))
    try{
      const rows=await read(db.transaction('frames').objectStore('frames').getAll())
      return Promise.all(rows.map(async({blob,key,captured})=>{
        const hash=await crypto.subtle.digest('SHA-256',blob.data??await blob.arrayBuffer())
        const sha=Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')
        return {key,captured,sha256:sha}
      }))
    }finally{db.close()}
  })
}

// A separate synthetic detector request tests delivery even in an empty scene.
// Never infer delivery from /health or from the POST alone.
export async function delivery(desk,device){
  return desk.evaluate(async({device,limit})=>{
    const canvas=document.createElement('canvas')
    canvas.getContext('2d').fillRect(0,0,120,80)
    const jpeg=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg'))
    const form=new FormData()
    const request_id=crypto.randomUUID().replaceAll('-','')
    for(const [key,value] of Object.entries({device_id:device,request_id,captured_ms:String(Date.now()),
      capture_source:'detector',person_count:'1'}))form.append(key,value)
    form.append('image',jpeg,'probe.jpg')
    const token=document.cookie.split('; ').find(s=>s.startsWith('csrf='))?.slice(5)
    const notice=document.querySelector('#notice')
    const start=performance.now()
    let seen
    const watcher=new MutationObserver(()=>{
      const match=notice.textContent.match(/^新预警 #(\d+) · ([\w-]+) ·/)
      if(match?.[2]===device)seen={id:Number(match[1]),noticeMs:Date.now(),noticeDelayMs:performance.now()-start}
    })
    watcher.observe(notice,{subtree:true,childList:true,characterData:true})
    try{
      const response=await fetch('/upload',{method:'POST',body:form,redirect:'error',
        headers:{'X-CSRF-Token':token},signal:AbortSignal.timeout(limit)})
      if(!response.ok)return {probe:'down'}
      const ack=await response.json()
      if(ack.request_id!==request_id||ack.duplicate!==false||ack.rule?.status!=='alert')return {probe:'down'}
      while(!seen&&performance.now()-start<limit)await new Promise(resolve=>setTimeout(resolve,20))
      if(!seen||seen.id!==ack.id||seen.noticeDelayMs>limit)return {probe:'down'}
      return {probe:'ok',requestId:request_id,eventId:ack.id,noticeMs:seen.noticeMs,noticeDelayMs:seen.noticeDelayMs}
    }finally{watcher.disconnect()}
  },{device,limit:policy.probeMs})
}
