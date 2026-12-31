// Run only via tests/mac-acceptance.sh in a disposable Mac fixture.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {appendFile,statfs,writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {promisify} from 'node:util'
import {createRun} from './output.mjs'
import {classify,policy,rates} from './health.mjs'
import {elapsed,extraMetrics,soakSlots,soakHTML} from './soak.mjs'
import {metrics,health,readReport} from './health-report.mjs'
import {origin,openPages,delivery,checkFixture} from './monitor-browser.mjs'

const {chromium}=createRequire(import.meta.url)('playwright-core')
const env=process.env
await checkFixture()
assert.match(env.HAWKEYE_SERVER_PID,/^\d+$/)

async function resources(){
  const {stdout}=await promisify(execFile)('/bin/ps',['-p',env.HAWKEYE_SERVER_PID,'-o','ppid=,rss=,%cpu=,comm='],
    {timeout:1000,env:{LC_ALL:'C'}})
  const [parent,rss,cpu,command]=stdout.trim().split(/\s+/)
  if(Number(parent)!==process.ppid||command?.split('/').at(-1)!=='hawkeye')return {}
  return {rssKiB:Number(rss),cpuPercent:Number(cpu)}
}

async function checkService(){
  try{
    const r=await fetch(origin+'/health',{redirect:'error',signal:AbortSignal.timeout(1500)})
    const body=await r.json()
    if(!r.ok||body.status!=='ok')return {service:'down'}
    return {service:'ok',tasks:body.queue}
  }catch{return {service:'down'}}
}

async function bounded(promise,timeout,fallback){
  let timer
  try{
    return await Promise.race([promise.catch(()=>fallback),new Promise(resolve=>{
      timer=setTimeout(()=>resolve(fallback),timeout)
    })])
  }finally{clearTimeout(timer)}
}

const snapshot=camera=>bounded(camera.evaluate(()=>window.snapshot()),1500,null)
async function observe(pages,device,previous){
  const [page,server,usage,diskFreeBytes]=await Promise.all([
    snapshot(pages.camera),checkService(),resources().catch(()=>({})),
    statfs('.').then(d=>d.bavail*d.bsize).catch(()=>null)
  ])
  const probe=server.service==='ok'
    ?await bounded(delivery(pages.desk,device),policy.probeMs+500,{probe:'unknown'})
    :{probe:'unknown'}
  const sample=rates(previous,page)
  const state=classify({...page,...sample,...server,...probe})
  const {mode,now,frameMs,inferenceMs,lastFrameMs,lastInferenceMs,pending,oldestMs,missed}=page||{}
  const {hidden,held,queuedBytes,enqueued,confirmed,retrying,uncertain}=page||{}
  const detectorMs=sample.accepted?page.detectorMs:null
  const modelMs=sample.accepted?page.modelMs:null
  const oldestAgeMs=oldestMs&&page.now>=oldestMs?page.now-oldestMs:null
  let reason='ok'
  if(!page)reason='page_missing'
  else if(server.service!=='ok')reason='service_down'
  else if(state.capture!=='ok')reason=mode==='active'?'frame':mode
  else if(state.inference!=='ok')reason='inference'
  else if(state.queue!=='ok')reason='queue'
  else if(probe.probe!=='ok')reason='delivery'
  else if(usage.rssKiB==null||diskFreeBytes==null)reason='resource_missing'
  return {page,values:{...server,...usage,diskFreeBytes,...probe,...state,mode,now,frameMs,inferenceMs,lastFrameMs,lastInferenceMs,
    hidden,held,queuedBytes,enqueued,confirmed,retrying,uncertain,...sample,detectorMs,modelMs,pending,oldestMs,oldestAgeMs,missed,reason}}
}

// Actions run after the preceding point. They never supply the observed status.
async function inject({camera,desk},slot){
  switch(slot){
    case 2: await camera.evaluate(()=>{window.block=true});break
    case 3:
      await camera.locator('#start').click()
      await camera.evaluate(()=>{window.block=false})
      await camera.locator('#start').click()
      break
    case 4: await camera.evaluate(()=>{window.freeze=true});break
    case 5: await camera.evaluate(()=>{window.freeze=false});break
    case 6:
      await camera.evaluate(()=>window.setOnline(false))
      await camera.locator('#snap').click()
      break
    case 7: await camera.evaluate(()=>window.setOnline(true));break
    case 9: case 10: await camera.locator('#start').click();break
    case 11:
      await desk.close()
      await writeFile('stop-monitor-server','',{flag:'wx'})
      break
  }
}

const stop=new AbortController()
const durationSeconds=Number(process.argv[2])
const interruptTest=process.argv[3]==='stop'
async function run(browser,kind){
  const fault=kind==='fault',soak=kind==='soak'
  const slots=soak?soakSlots(process.argv[2]):fault?11:3
  const pages=await openPages(browser)
  const first=await snapshot(pages.camera)
  assert.ok(first?.modelMs>0)
  const start=performance.now(),startMs=Date.now()
  const {dir,save}=await createRun('health-'+kind,{kind,slots,startMs,policy,monitorVersion:soak?2:1,
    ...(soak?{durationSeconds,loginMs:pages.loginMs,interruptTest,source:'canvas',sleepPolicy:'unchanged'}:{}),
    targetHz:2,tracking:false,chrome:browser.version(),
    go:env.HAWKEYE_MONITOR_GO,mysql:env.HAWKEYE_MONITOR_MYSQL})
  const files=[['metrics.csv',soak?metrics.concat(extraMetrics):metrics],['health.csv',health]]
  for(const [name,columns] of files)await save(name,columns.join(',')+'\n')
  const sinceStart=()=>soak?elapsed(Date.now()-startMs,performance.now()-start):performance.now()-start
  let summary,previous=first
  const rows=[]
  try{
    for(let slot=1;slot<=slots;slot++){
      const due=slot*policy.slotMs
      if(fault)await inject(pages,slot)
      // Force one actual missed deadline. Do not backfill it from a later probe.
      const extra=fault&&slot===8?policy.maxLagMs+300:0
      const wait=Math.ceil(due+extra-sinceStart())
      if(wait>0){
        try{await sleep(wait,null,{signal:stop.signal})}
        catch(err){if(!stop.signal.aborted)throw err}
      }
      if(stop.signal.aborted)break
      const lagMs=Math.max(0,Math.round(sinceStart()-due))
      const row={slot,plannedMs:startMs+slot*policy.slotMs,lagMs}
      if(lagMs>policy.maxLagMs){
        Object.assign(row,{capture:'unknown',inference:'unknown',service:'unknown',queue:'unknown',
          probe:'unknown',endToEnd:'unknown',reason:'late'})
        previous=null
      }else{
        row.observedMs=Date.now()
        row.wallDriftMs=Math.round(row.observedMs-startMs-(performance.now()-start))
        // A fixed probe device avoids populating the dashboard with thousands of devices.
        const device=soak?'HEALTH-PROBE-SOAK':'HEALTH-PROBE-'+kind+'-'+slot
        const {page,values}=await observe(pages,device,previous)
        Object.assign(row,values)
        previous=page
      }
      rows.push(row)
      for(const [name,columns] of files){
        await appendFile(join(dir,name),columns.map(k=>row[k]??'').join(',')+'\n',{flush:true})
      }
      if(!soak||slot%6===0||slot===slots||row.reason!=='ok')
        console.log(kind,slot,row.reason,row.capture,row.inference,row.service,row.endToEnd)
      if(soak&&interruptTest&&slot===2)await writeFile('stop-after-flush','',{flag:'wx'})
    }
  }finally{
    summary=await readReport(dir)
    await save('summary.json',JSON.stringify(summary,null,2)+'\n')
    if(soak)await save('report.html',soakHTML(summary))
    await pages.context.close()
  }
  if(soak){
    assert.equal(stop.signal.aborted,interruptTest,'unexpected monitor stop')
    assert.equal(rows.length,interruptTest?2:slots)
    for(const row of rows){
      for(const key of ['hidden','held','queuedBytes','enqueued','confirmed','retrying','uncertain','failed','stale','interrupted'])
        assert.equal(row[key],0,'slot '+row.slot+' unexpected '+key)
      assert.match(row.requestId,/^[a-f0-9]{32}$/)
    }
    assert.equal(summary.endToEnd.ok,rows.length)
    assert.equal(summary.endToEnd.unknown,slots-rows.length)
    assert.equal(summary.soak.missing,slots-rows.length)
    const ids=rows.map(r=>[r.eventId,r.requestId].join('\t'))
    await writeFile('expected.tsv',ids.join('\n')+'\n',{flag:'wx'})
  }
  if(fault)assert.deepEqual(rows.map(r=>r.reason),['ok','inference','ok','stalled','ok','queue','ok','late','idle','ok','service_down'])
  else for(const row of rows)assert.equal(row.reason,'ok','slot '+row.slot)
  for(const r of rows){
    assert.equal(r.endToEnd,r.reason==='ok'?'ok':r.reason==='late'?'unknown':'down')
    if(r.service==='ok'){
      assert.ok(r.rssKiB>0&&r.cpuPercent>=0&&r.diskFreeBytes>0)
      assert.equal(r.probe,'ok')
    }
    if(r.reason==='ok')assert.ok(r.actualHz>0&&r.modelMs>0&&r.accepted>0&&r.missed===0)
  }
  if(fault){
    assert.equal(rows[1].mode,'inference_stale')
    assert.equal(rows[1].capture,'ok')
    assert.equal(rows[5].pending,1)
    assert.ok(rows[5].oldestAgeMs>0)
    assert.equal(rows[6].pending,0)
    assert.ok(rows[8].lastInferenceMs&&rows[8].lastFrameMs&&!rows[8].windowMs)
    assert.equal(rows[10].capture,'ok')
    assert.equal(rows[10].inference,'ok')
    assert.equal(rows[10].probe,'unknown')
    assert.equal(rows[10].rssKiB,undefined)
  }
  return rows.filter(r=>r.probe==='ok').length
}

const continuous=process.argv.length>2
if(continuous){
  soakSlots(process.argv[2])
  if(interruptTest)assert.equal(durationSeconds,60)
  for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>stop.abort())
}
const browser=await chromium.launch({executablePath:env.CHROME_BIN,handleSIGINT:!continuous,handleSIGTERM:!continuous,args:['--disable-background-networking','--no-proxy-server']})
try{
  if(continuous){
    const count=await run(browser,'soak')
    console.log(interruptTest?'Controlled interruption':'Continuous sample',count,'matched alerts')
  }else{
    const normal=await run(browser,'normal')
    const fault=await run(browser,'fault')
    await writeFile('probe-count',String(normal+fault),{flag:'wx'})
    console.log('Monitor PASS',normal,fault,'matched alerts')
  }
}finally{await browser.close()}
