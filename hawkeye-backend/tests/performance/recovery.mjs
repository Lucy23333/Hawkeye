// Run only via tests/mac-acceptance.sh --recovery. Never use a live instance.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {appendFile,writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {cameraContext,checkFixture,loginCamera,openCamera,origin} from './monitor-browser.mjs'
import {createRun} from './output.mjs'

const {chromium}=createRequire(import.meta.url)('playwright-core')
const limits={sessionMs:15000,stopMs:11500,signalMs:1500,recoverMs:8000,hiddenMs:3500}
const columns=['step','now','mode','frameMs','inferenceMs','lastFrameMs','lastInferenceMs',
  'attempts','accepted','pending','oldestMs','missed','disabled','detached']
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const expected=[]

// Inspect the one queue in this fresh context. Do not retain the JPEG or account.
async function queued(camera){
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
      if(!rows.length)return null
      if(rows.length!==1)throw Error('unexpected queue length')
      const {key,captured,blob}=rows[0]
      const bytes=blob.data??await blob.arrayBuffer()
      const hash=await crypto.subtle.digest('SHA-256',bytes)
      return {key,captured,sha256:Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')}
    }finally{db.close()}
  })
}

function stationary(before,after){
  for(const key of ['lastFrameMs','lastInferenceMs','attempts','accepted']){
    assert.ok(before[key]>0)
    assert.equal(after[key],before[key],key+' advanced while stopped')
  }
}

async function run(browser,kind){
  const device='RECOVERY-'+kind.toUpperCase()
  const context=await cameraContext(browser)
  const {dir,save}=await createRun('recovery-'+kind,{kind,limits,chrome:browser.version(),
    go:process.env.HAWKEYE_MONITOR_GO,mysql:process.env.HAWKEYE_MONITOR_MYSQL,
    targetHz:2,tracking:false,serverExpiryOnly:true})
  const file=join(dir,'events.csv')
  await save('events.csv',columns.join(',')+'\n')
  const result={kind,loginStartMs:Date.now()}
  let uploads=0
  context.on('response',r=>{
    if(r.url()===origin+'/api/heartbeat'&&r.status()===401)result.rejectedBeatMs=Date.now()
  })
  context.on('request',r=>{if(r.url()===origin+'/upload')uploads++})
  try{
    await loginCamera(context)
    result.loginEndMs=Date.now()
    let camera=await openCamera(context,device)
    async function record(step){
      const row=await camera.evaluate(step=>({step,...window.snapshot(),
        disabled:document.querySelector('#start').disabled,
        detached:!document.querySelector('video').srcObject}),step)
      await appendFile(file,columns.map(k=>row[k]??'').join(',')+'\n',{flush:true})
      assert.equal(row.missed,0)
      return row
    }
    const first=await record('baseline')
    assert.ok(first.mode==='active'&&first.modelMs>0&&first.pending===0)
    let pending,ackResponse
    async function withUpload(action){
      const [response,value]=await Promise.all([
        context.waitForEvent('response',{predicate:r=>r.url()===origin+'/upload',timeout:limits.recoverMs}),
        action()
      ])
      ackResponse=response
      return value
    }
    if(kind==='hidden'){
      result.injectMs=Date.now()
      const beat=camera.waitForResponse(r=>r.url()===origin+'/api/heartbeat'&&r.request().postDataJSON().state==='paused')
      await camera.evaluate(()=>{
        Object.defineProperty(document,'hidden',{configurable:true,value:true})
        document.dispatchEvent(new Event('visibilitychange'))
        document.querySelector('#snap').click()
      })
      const paused=await record('paused')
      result.detectMs=paused.now
      assert.equal(paused.mode,'paused')
      assert.equal((await beat).status(),204)
      await sleep(limits.hiddenMs)
      const held=await record('background')
      stationary(paused,held)
      assert.equal(held.mode,'paused')
      assert.equal(held.pending,0)
      result.action='foreground'
      result.actionMs=Date.now()
      const starting=await camera.evaluate(()=>{
        delete document.hidden
        document.dispatchEvent(new Event('visibilitychange'))
        return window.snapshot().mode
      })
      assert.equal(starting,'starting')
    }else if(kind==='ended'){
      result.injectMs=Date.now()
      await camera.evaluate(()=>{
        const track=document.querySelector('video').srcObject.getVideoTracks()[0]
        track.stop()
        track.dispatchEvent(new Event('ended'))
      })
      const ended=await record('disconnected')
      result.detectMs=ended.now
      assert.ok(ended.mode==='stalled'&&ended.detached&&!ended.frameMs&&!ended.inferenceMs)
      await camera.evaluate(()=>{
        const original=navigator.mediaDevices.getUserMedia
        navigator.mediaDevices.getUserMedia=async()=>{
          navigator.mediaDevices.getUserMedia=original
          throw new DOMException('denied','NotAllowedError')
        }
        document.querySelector('#start').click()
      })
      await camera.waitForFunction(()=>document.querySelector('#notice').textContent.includes('NotAllowedError'))
      const denied=await record('denied')
      stationary(ended,denied)
      assert.ok(denied.mode==='stalled'&&denied.detached)
      result.action='restart_after_denial'
      result.actionMs=Date.now()
      await camera.locator('#start').click()
    }else if(kind==='expiry'){
      // Suppress only queue delivery. Heartbeats still reach the short-lived session.
      await camera.evaluate(()=>window.setOnline(false))
      await camera.locator('#snap').click()
      await camera.waitForFunction(()=>window.snapshot().pending===1)
      pending=await queued(camera)
      assert.ok(pending)
      await record('queued')
      const status=async()=>(await context.request.get(origin+'/api/session',{maxRedirects:0,timeout:1500})).status()
      result.injectMs=result.loginStartMs+limits.sessionMs
      await sleep(Math.max(0,result.injectMs-500-Date.now()))
      assert.equal(await status(),200)
      result.lastAuthorizedMs=Date.now()
      await sleep(Math.max(0,result.loginEndMs+limits.sessionMs-Date.now()+50))
      assert.equal(await status(),401)
      result.firstRejectedMs=Date.now()
      assert.ok(result.firstRejectedMs-result.injectMs<limits.signalMs)
      assert.ok((await context.cookies(origin)).some(c=>c.name==='session'))
      await record('expired')
      await camera.waitForFunction(()=>document.querySelector('#start').disabled,null,{timeout:limits.stopMs})
      const stopped=await record('stopped')
      result.detectMs=stopped.now
      assert.ok(stopped.mode==='idle'&&stopped.detached&&!stopped.frameMs&&!stopped.inferenceMs)
      assert.ok(result.rejectedBeatMs>=result.injectMs&&result.rejectedBeatMs<=stopped.now)
      assert.match(await camera.locator('#notice').textContent(),/授权失效/)
      await camera.evaluate(()=>window.setOnline(true))
      assert.deepEqual(await queued(camera),pending)
      result.action='login_reopen_start'
      result.actionMs=Date.now()
      await loginCamera(context)
      await camera.evaluate(()=>window.dispatchEvent(new Event('online')))
      const old=await record('old_tab')
      stationary(stopped,old)
      assert.ok(old.disabled&&old.pending===1&&old.detached)
      assert.equal(uploads,0)
      await camera.close()
      camera=await withUpload(()=>openCamera(context,device))
    }
    if(kind!=='normal'){
      const stopLimit=kind==='expiry'?limits.stopMs:limits.signalMs
      assert.ok(result.detectMs>=result.injectMs&&result.detectMs-result.injectMs<=stopLimit)
      await camera.waitForFunction(since=>{
        const s=window.snapshot()
        return s.mode==='active'&&s.frameMs>since&&s.inferenceMs>since
      },result.actionMs,{timeout:limits.recoverMs})
      const recovered=await record('recovered')
      result.recoveredMs=recovered.now
      assert.ok(result.recoveredMs-result.actionMs<=limits.recoverMs)
      assert.equal(uploads,pending?1:0)
    }
    if(!pending){
      await withUpload(()=>camera.locator('#snap').click())
    }
    assert.equal(ackResponse.status(),200)
    assert.equal(ackResponse.request().frame().page(),camera)
    const receipt=await ackResponse.json()
    assert.equal(receipt.duplicate,false)
    assert.match(receipt.request_id,/^[a-f0-9]{32}$/)
    assert.ok(receipt.id>0&&receipt.rule.captured_ms>0)
    await camera.waitForFunction(()=>window.snapshot().pending===0&&document.querySelector('#sync').textContent.includes('本机无待传'))
    assert.equal(await queued(camera),null)
    const photo=await context.request.get(origin+'/uploads/'+encodeURIComponent(receipt.filename),{maxRedirects:0})
    assert.equal(photo.status(),200)
    const bytes=await photo.body()
    assert.equal(bytes.readUInt16BE(),0xffd8)
    if(pending)assert.deepEqual({key:receipt.request_id,captured:receipt.rule.captured_ms,sha256:digest(bytes)},pending)
    const final=await record('confirmed')
    assert.equal(final.mode,'active')
    assert.equal(uploads,1)
    expected.push([device,receipt.id,receipt.request_id,receipt.rule.captured_ms].join('\t'))
    Object.assign(result,{confirmedMs:final.now,eventId:receipt.id,uploads,pending:final.pending,
      retainedEvidence:pending?true:null})
    await save('summary.json',JSON.stringify(result,null,2)+'\n')
    console.log('Recovery',kind,'PASS',result)
  }finally{await context.close()}
}

await checkFixture()
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--disable-background-networking','--no-proxy-server']})
try{
  for(const kind of ['normal','hidden','ended','expiry'])await run(browser,kind)
  await writeFile('expected.tsv',expected.join('\n')+'\n',{flag:'wx'})
}finally{await browser.close()}
