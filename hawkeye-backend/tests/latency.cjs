// Fixed synthetic observations to the real local desk. The rule and notice
// share one monotonic clock. This deliberately excludes capture and inference.
const assert=require('node:assert/strict')
const {chromium}=require('playwright-core')
const base='http://127.0.0.1:18081'

// Register before the desk's onmessage handler. The browser can receive SSE before the HTTP ack.
function watchDelivery(){
  window.deliveries=new Map()
  window.EventSource=class extends EventSource {
    constructor(...args){
      super(...args)
      this.addEventListener('message',event=>{
        const at=performance.now()
        const msg=JSON.parse(event.data)
        if(msg.type==='ALERT'&&msg.device_id.startsWith('TIMING-')){
          const previous=window.deliveries.get(msg.device_id)
          window.deliveries.set(msg.device_id,{at,id:msg.event_id,count:(previous?.count||0)+1})
        }
      })
    }
  }
}

async function experiment({rule,delivery}){
  const {Presence,inZone}=await import('/vision/detection.mjs')
  const {footPoint}=await import('/vision/incident.mjs')
  const headers={'X-Hawkeye-Timing':'1','X-CSRF-Token':document.cookie.split('; ').find(v=>v.startsWith('csrf=')).slice(5)}
  const canvas=document.createElement('canvas')
  canvas.width=delivery.width
  canvas.height=delivery.height
  const ctx=canvas.getContext('2d')
  const jpeg=q=>new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',q))
  const uuid=()=>crypto.randomUUID().replaceAll('-','')
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const {zone}=rule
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
    const start=performance.now()
    const r=await fetch(path,{method:'POST',headers,body:form,redirect:'error',signal:AbortSignal.timeout(5000)})
    if(!r.ok)throw Error(path+' '+r.status)
    const ack=path==='/upload'?await r.json():await r.arrayBuffer()
    const elapsed=performance.now()-start
    return {ack,start,elapsed,bytes:Number(r.headers.get('X-Fixture-Body-Bytes')),timing:r.headers.get('Server-Timing')}
  }
  // Stagger virtual cameras by one sample so each notification is observable.
  const lanes=Array.from({length:delivery.visits},(_,i)=>({
    device_id:'TIMING-'+(i+1),p:new Presence(rule.hits===3,rule.dwellMs),
    box:{x:360+6*i,y:170,w:60,h:160},start:i
  }))
  try{
    for(let tick=0;tick<delivery.visits+10&&rows.length<lanes.length;tick++){
      const time=performance.now()
      for(const lane of lanes){
        if(lane.start>tick||lane.done)continue
        const {device_id,box}=lane
        const now=performance.now()
        lane.entry??=now
        if(!lane.p.observe(Number(inZone(box,zone,0,0)),now))continue
        lane.done=true
        ctx.fillStyle='#113355'
        ctx.fillRect(0,0,canvas.width,canvas.height)
        ctx.fillStyle='white'
        ctx.fillRect(box.x,box.y,box.w,box.h)
        const encodeStart=performance.now()
        const preview=await jpeg(delivery.previewQuality)
        const previewEnd=performance.now()
        const capture=await jpeg(delivery.captureQuality)
        const captureEnd=performance.now()
        const observation=JSON.stringify({episode_id:uuid(),model:'fixture',points:[footPoint(box,0,0)]})
        const stream=await send('/api/preview',{device_id,mode:'stream'},preview)
        const request_id=uuid()
        const upload=await send('/upload',{device_id,request_id,capture_source:'detector',
          captured_ms:String(Date.now()),person_count:'1',observation},capture)
        const {ack}=upload
        if(ack.request_id!==request_id||ack.rule.status!=='alert'||ack.duplicate!==false)throw Error('incorrect receipt '+device_id)
        const deadline=performance.now()+5000
        while(!notices.has(device_id)&&performance.now()<deadline)await sleep(10)
        const seen=notices.get(device_id)
        const delivered=window.deliveries.get(device_id)
        if(!seen||seen.id!==ack.id||delivered?.id!==ack.id)throw Error('missing or incorrect notice '+device_id)
        const timing=Object.fromEntries((upload.timing||'').split(', ').map(pair=>pair.split(';dur=')))
        rows.push({visit:lane.start+1,id:ack.id,entry:lane.entry,trigger:now,send:upload.start,
          sse:delivered.at,notice:seen.at,ruleMs:now-lane.entry,linkMs:seen.at-now,totalMs:seen.at-lane.entry,
          previewEncodeMs:previewEnd-encodeStart,captureEncodeMs:captureEnd-previewEnd,
          previewMs:stream.elapsed,uploadAckMs:upload.elapsed,transactionMs:Number(timing.transaction),
          persistMs:Number(timing.persist),commitMs:Number(timing.commit),
          uploadToSseMs:delivered.at-upload.start,pageMs:seen.at-delivered.at,
          previewBytes:stream.bytes,captureBytes:upload.bytes,previewJPEG:preview.size,captureJPEG:capture.size,
          observationJSON:new TextEncoder().encode(observation).length})
      }
      await sleep(Math.max(1,Math.ceil(delivery.stepMs-(performance.now()-time))))
    }
    for(const lane of lanes){
      if(window.deliveries.get(lane.device_id)?.count!==1)throw Error('expected one alert '+lane.device_id)
    }
    return {timeOrigin:performance.timeOrigin,rows}
  }finally{watcher.disconnect()}
}

;(async()=>{
  const {baseline,distribution}=await import('./performance/baseline.mjs')
  const {saveRun}=await import('./performance/output.mjs')
  assert.equal(process.env.HAWKEYE_MAC_FIXTURE,'1')
  assert.equal(process.env.HAWKEYE_ARMED_HOURS,'always')
  assert.equal(process.env.HAWKEYE_ADDR,'127.0.0.1:18081')
  assert.equal(process.env.HAWKEYE_AI_MODE,'off')
  assert.equal(process.env.DING_WEBHOOK,'')
  assert.match(process.env.HAWKEYE_DSN||'',/\/(stage_ci|hk_test_\w+)\?/)
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--disable-background-networking','--no-proxy-server']})
  try{
    const page=await browser.newPage()
    await page.route('**/*',r=>r.request().url().startsWith(base+'/')?r.continue():r.abort())
    assert.equal((await page.request.post(base+'/login',{data:{username:'testadmin',password:process.env.ADMIN_PASS}})).status(),200)
    await page.addInitScript(watchDelivery)
    await page.goto(base+'/app')
    await page.waitForSelector('#live.online',{timeout:8000})
    const {timeOrigin,rows}=await page.evaluate(experiment,baseline)
    const count=baseline.delivery.visits
    assert.equal(rows.length,count)
    assert.equal(new Set(rows.map(r=>r.id)).size,count)
    for(const r of rows){
      assert.ok(r.ruleMs>=baseline.rule.dwellMs&&r.trigger<=r.send&&r.send<=r.sse&&r.sse<=r.notice)
      assert.ok(r.transactionMs>=r.persistMs&&r.persistMs>=r.commitMs&&r.commitMs>=0)
      assert.ok(r.previewBytes>r.previewJPEG&&r.captureBytes>r.captureJPEG+r.observationJSON)
    }
    const bytes={},durations={}
    for(const key of Object.keys(rows[0])){
      if(key.endsWith('Ms')){
        const stats=distribution(rows.map(r=>r[key]))
        assert.equal(stats.n,count)
        durations[key]=stats
        console.log(key,'n/p50/p95',stats.n,stats.p50.toFixed(3),stats.p95.toFixed(3))
      }else if(/Bytes|JPEG|JSON/.test(key))bytes[key]=rows.reduce((n,row)=>n+row[key],0)
    }
    console.log(count,'visits, payload bytes',bytes)
    await saveRun('delivery',{chrome:browser.version(),timeOrigin,startedUTC:new Date(timeOrigin).toISOString(),
      suite:process.env.HAWKEYE_TIMING_SUITE,go:process.env.HAWKEYE_TIMING_GO,mysql:process.env.HAWKEYE_TIMING_MYSQL},
      rows,{count,bytes,durations})
  }finally{await browser.close()}
})().catch(e=>{console.error(e.message.slice(0,250));process.exitCode=1})
