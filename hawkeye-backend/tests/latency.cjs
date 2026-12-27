// Fixed synthetic observations to the real local desk. The rule and notice
// share one monotonic clock. This deliberately excludes capture and inference.
const assert=require('node:assert/strict')
const {chromium}=require('playwright-core')
const base='http://127.0.0.1:18081'

async function experiment(){
  const {Presence,inZone}=await import('/vision/detection.mjs')
  const {footPoint}=await import('/vision/incident.mjs')
  const headers={'X-CSRF-Token':document.cookie.split('; ').find(v=>v.startsWith('csrf=')).slice(5)}
  const canvas=document.createElement('canvas')
  canvas.width=640
  canvas.height=640
  const ctx=canvas.getContext('2d')
  const jpeg=q=>new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',q))
  const uuid=()=>crypto.randomUUID().replaceAll('-','')
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const zone={left:.5,top:0,right:1,bottom:1}
  const bytes={previewJPEG:0,observationJSON:0,captureJPEG:0}
  const rows=[]
  const notices=new Map()
  const notice=document.querySelector('#notice')
  const watcher=new MutationObserver(()=>{
    const match=notice.textContent.match(/^新预警 #(\d+) · (TIMING-\d+) ·/)
    if(match&&!notices.has(match[2]))notices.set(match[2],{id:Number(match[1]),at:performance.now()})
  })
  watcher.observe(notice,{childList:true,subtree:true,characterData:true})
  const send=async(path,fields,image)=>{
    const form=new FormData()
    for(const [name,value] of Object.entries(fields))form.append(name,value)
    form.append('image',image,'fixture.jpg')
    const r=await fetch(path,{method:'POST',headers,body:form,redirect:'error',signal:AbortSignal.timeout(5000)})
    if(!r.ok)throw Error(path+' '+r.status)
    return r
  }
  // Stagger virtual cameras by one sample so each notification is observable.
  const lanes=Array.from({length:20},(_,i)=>({
    device_id:'TIMING-'+(i+1),p:new Presence(true,3000),
    box:{x:360+6*i,y:170,w:60,h:160},start:i
  }))
  try{
    for(let tick=0;tick<30&&rows.length<lanes.length;tick++){
      const time=performance.now()
      for(const lane of lanes){
        if(lane.start>tick||lane.done)continue
        const {device_id,box}=lane
        const now=performance.now()
        lane.entry??=now
        if(!lane.p.observe(Number(inZone(box,zone,0,0)),now))continue
        lane.done=true
        ctx.fillStyle='#113355'
        ctx.fillRect(0,0,640,640)
        ctx.fillStyle='white'
        ctx.fillRect(box.x,box.y,box.w,box.h)
        const preview=await jpeg(.55),capture=await jpeg(.9)
        const observation=JSON.stringify({episode_id:uuid(),model:'fixture',points:[footPoint(box,0,0)]})
        bytes.previewJPEG+=preview.size
        bytes.captureJPEG+=capture.size
        bytes.observationJSON+=new TextEncoder().encode(observation).length
        await send('/api/preview',{device_id,mode:'stream'},preview)
        const r=await send('/upload',{device_id,request_id:uuid(),capture_source:'detector',
          captured_ms:String(Date.now()),person_count:'1',observation},capture)
        const ack=await r.json()
        const deadline=performance.now()+5000
        while(!notices.has(device_id)&&performance.now()<deadline)await sleep(10)
        const seen=notices.get(device_id)
        if(!seen||seen.id!==ack.id||ack.rule.status!=='alert'||ack.duplicate)throw Error('missing or incorrect notice')
        rows.push({id:ack.id,rule:now-lane.entry,link:seen.at-now,total:seen.at-lane.entry})
      }
      await sleep(Math.max(1,Math.ceil(500-(performance.now()-time))))
    }
    return {bytes,rows}
  }finally{watcher.disconnect()}
}

;(async()=>{
  assert.equal(process.env.HAWKEYE_ADDR,'127.0.0.1:18081')
  assert.equal(process.env.HAWKEYE_AI_MODE,'off')
  assert.equal(process.env.DING_WEBHOOK,'')
  assert.match(process.env.HAWKEYE_DSN||'',/\/(stage_ci|hk_test_\w+)\?/)
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--disable-background-networking','--no-proxy-server']})
  try{
    const page=await browser.newPage()
    await page.route('**/*',r=>r.request().url().startsWith(base+'/')?r.continue():r.abort())
    assert.equal((await page.request.post(base+'/login',{data:{username:'testadmin',password:process.env.ADMIN_PASS}})).status(),200)
    await page.goto(base+'/app')
    await page.waitForSelector('#live.online',{timeout:8000})
    const {bytes,rows}=await page.evaluate(experiment)
    assert.equal(rows.length,20)
    assert.equal(new Set(rows.map(r=>r.id)).size,20)
    assert.ok(rows.every(r=>r.rule>=3000&&r.link>=0))
    console.log('20 visits, payload bytes',bytes)
    for(const field of ['rule','link','total']){
      const v=rows.map(r=>r[field]).sort((a,b)=>a-b)
      console.log(field,'p50/p95 ms',v[9].toFixed(1),v[18].toFixed(1))
    }
  }finally{await browser.close()}
})().catch(e=>{console.error(e.message.slice(0,250));process.exitCode=1})
