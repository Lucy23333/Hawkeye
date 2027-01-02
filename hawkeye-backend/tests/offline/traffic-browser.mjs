// Run only inside the disposable Mac suite. The desk and the uploader share
// one page clock per batch. No source timestamps enter the HTTP clock.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {setTimeout as sleep} from 'node:timers/promises'
import {checkFixture,origin} from '../performance/monitor-browser.mjs'
import {createRun} from '../performance/output.mjs'
import {exampleSamples} from './replay-example.mjs'
import {plan,profile,report} from './traffic.mjs'

function watchAlerts(){
  window.alertTimes=new Map()
  window.EventSource=class extends EventSource {
    constructor(...args){
      super(...args)
      this.addEventListener('message',event=>{
        const at=performance.now()
        const msg=JSON.parse(event.data)
        if(msg.type!=='ALERT')return
        const times=window.alertTimes.get(msg.event_id)??[]
        times.push({at,device:msg.device_id})
        window.alertTimes.set(msg.event_id,times)
      })
    }
  }
}

async function measure({batch,samples,profile}){
  const {footPoint}=await import('/vision/incident.mjs')
  const headers={'X-Hawkeye-Timing':'1','X-CSRF-Token':document.cookie.split('; ').find(v=>v.startsWith('csrf=')).slice(5)}
  const canvas=document.createElement('canvas')
  canvas.width=profile.width
  canvas.height=profile.height
  const ctx=canvas.getContext('2d')
  const uuid=()=>crypto.randomUUID().replaceAll('-','')
  const now=()=>performance.now()
  const notice=document.querySelector('#notice')
  const notices=new Map()
  new MutationObserver(()=>{
    const m=notice.textContent.match(/^新预警 #(\d+) · (TRAFFIC-[ABCD]) ·/)
    if(m)notices.set(Number(m[1]),{at:now(),device:m[2]})
  }).observe(notice,{childList:true,subtree:true,characterData:true})
  const rows=[],receipts=[]
  let image,fields
  for(const step of batch){
    const row={...step}
    const device_id='TRAFFIC-'+step.method
    const preview=step.type==='preview',retry=step.type==='retry'
    if(!retry){
      const [box]=samples[step.frame].boxes
      ctx.fillStyle='#113355'
      ctx.fillRect(0,0,canvas.width,canvas.height)
      ctx.fillStyle='white'
      if(box)ctx.fillRect(box.x,box.y,box.w,box.h)
      // Same moving marker at a given source frame under every rule.
      ctx.fillRect(3*step.frame,552,16,16)
      row.encode=now()
      image=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',
        preview?profile.previewQuality:profile.captureQuality))
      row.encoded=now()
      fields=preview?{device_id,mode:'stream'}:{device_id,request_id:uuid(),capture_source:'detector',
        captured_ms:String(Date.now()),person_count:'1',
        observation:JSON.stringify({episode_id:uuid(),model:'fixture',points:[footPoint(box,0,0)]})}
    }
    row.jpeg=image.size
    const form=new FormData()
    for(const [k,v] of Object.entries(fields))form.append(k,v)
    form.append('image',image,'fixture.jpg')
    const url=preview?'/api/preview':'/upload'
    row.send=now()
    const r=await fetch(url,{method:'POST',headers,body:form,redirect:'error',signal:AbortSignal.timeout(5000)})
    if(!r.ok)throw Error(url+' '+r.status+' frame '+step.frame)
    const ack=preview?await r.arrayBuffer():await r.json()
    row.ack=now()
    row.bytes=Number(r.headers.get('X-Fixture-Body-Bytes'))
    if(!preview){
      if(ack.request_id!==fields.request_id||String(ack.rule.captured_ms)!==fields.captured_ms||
        ack.rule.status!=='alert'||ack.duplicate!==retry)throw Error('incorrect receipt')
      row.id=ack.id
      row.duplicate=ack.duplicate
      if(!retry){
        receipts.push([device_id,ack.id,fields.request_id,fields.captured_ms].join('\t'))
        const timing=Object.fromEntries((r.headers.get('Server-Timing')||'').split(', ').map(v=>v.split(';dur=')))
        for(const k of ['transaction','persist','commit']){
          if(!timing[k])throw Error('missing '+k)
          row[k+'Ms']=Number(timing[k])
        }
        const until=now()+5000
        while(!notices.has(ack.id)&&now()<until)await new Promise(resolve=>setTimeout(resolve,5))
        const seen=notices.get(ack.id),event=window.alertTimes.get(ack.id)?.[0]
        if(seen?.device!==device_id||event?.device!==device_id)throw Error('missing or wrong alert '+ack.id)
        row.sse=event.at
        row.notice=seen.at
      }
    }
    rows.push(row)
  }
  // A retry should not produce another alert. Allow pending messages to arrive.
  await new Promise(resolve=>setTimeout(resolve,250))
  if(window.alertTimes.size!==receipts.length||[...window.alertTimes.values()].some(v=>v.length!==1))
    throw Error('unexpected alert count')
  return {rows,receipts,timeOrigin:performance.timeOrigin}
}

await checkFixture()
const {chromium}=createRequire(import.meta.url)('playwright-core')
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--disable-background-networking','--no-proxy-server']})
try{
  const context=await browser.newContext()
  await context.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort())
  assert.equal((await context.request.post(origin+'/login',{data:{username:'testadmin',password:process.env.ADMIN_PASS},
    maxRedirects:0})).status(),200)
  await context.addInitScript(watchAlerts)
  const requests=[],expected=[],timeOrigins=[]
  const batches=plan()
  for(const [i,batch] of batches.entries()){
    if(i)await sleep(profile.pauseMs)
    const page=await context.newPage()
    await page.goto(origin+'/app')
    await page.waitForSelector('#live.online',{timeout:8000})
    const result=await page.evaluate(measure,{batch,samples:exampleSamples(),profile})
    requests.push(...result.rows)
    expected.push(...result.receipts)
    timeOrigins.push(result.timeOrigin)
    await page.close()
    console.log('Traffic batch',i+1,'/',batches.length,'requests',result.rows.length,'captures',result.receipts.length)
  }
  const sql=`SELECT COUNT(*) FROM events; SELECT COUNT(*) FROM capture_receipts;
    SELECT e.device_id,e.id,LOWER(HEX(c.request_id)),c.captured_ms FROM events e JOIN capture_receipts c
    ON c.event_id=e.id AND c.device_id=e.device_id ORDER BY e.id`
  const actual=execFileSync(process.argv[2],['--no-defaults','--protocol=socket','-uroot','--socket='+process.cwd()+'/sql.sock',
    '-NBe',sql,'stage_ci'],{encoding:'utf8'}).trimEnd().split('\n')
  assert.deepEqual(actual,[String(expected.length),String(expected.length),...expected])
  const data={profile,requests}
  const summary=report(data)
  const {save}=await createRun('traffic',{chrome:browser.version(),timeOrigins,go:process.env.HAWKEYE_TIMING_GO,
    mysql:process.env.HAWKEYE_TIMING_MYSQL,profile})
  await save('requests.json',JSON.stringify(data)+'\n')
  await save('summary.json',JSON.stringify(summary,null,2)+'\n')
  console.table(Object.entries(summary.methods).map(([method,s])=>({method,triggers:s.score.total,
    match:s.score.match,miss:s.score.miss,preview:s.preview.bytes,capture:s.capture.bytes,retry:s.retry.bytes,
    total:s.totalBytes,saved:s.totalSavedVsA})))
  console.log('Traffic database reconciliation PASS',expected.length)
}finally{await browser.close()}
