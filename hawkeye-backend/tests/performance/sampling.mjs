import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {runChrome} from '../chrome.mjs'
import {baseline,samplingSummary} from './baseline.mjs'
import {saveRun} from './output.mjs'

async function exercise(){
  const {targetHz,tracking,sourceHz,width,height,shade,warmup,windowMs,rule}=JSON.parse(document.body.dataset.test)
  const el=id=>document.getElementById(id)
  const source=document.createElement('canvas')
  source.width=width
  source.height=height
  const ctx=source.getContext('2d')
  ctx.fillStyle='rgb('+[shade,shade,shade].join(',')+')'
  const timer=setInterval(()=>ctx.fillRect(0,0,width,height),1000/sourceHz)
  navigator.mediaDevices.getUserMedia=async()=>source.captureStream(sourceHz)
  document.cookie='csrf=test'
  let unexpected=0
  const send=window.fetch
  window.fetch=async (path,options)=>{
    if(path==='/pass'||path==='/fail')return send(path,options)
    if(path==='/api/session')return Response.json({account:'test',role:'admin'})
    if(path==='/api/heartbeat')return new Response(null,{status:204})
    unexpected++
    throw Error('unexpected request')
  }
  const {sampleEvents}=await import('/vision/camera.mjs')
  const rows=[]
  sampleEvents.addEventListener('sample',e=>rows.push(e.detail))
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  while(el('start').disabled)await sleep(10)
  el('zone').value='right'
  el('zone').dispatchEvent(new Event('change'))
  el('strict').checked=rule.hits===3
  el('dwell').value=String(rule.dwellMs/1000)
  el('tracking').checked=tracking
  el('rate').value=String(targetHz)
  el('tracking').dispatchEvent(new Event('change'))
  el('start').click()
  // Wait for a start beyond the cut so the last in-window request is fully accounted for.
  while(rows.length<=warmup||rows.at(-1).sampleMs<rows[warmup].sampleMs+windowMs){
    if(rows.at(-1)?.status==='failed'||el('state').textContent==='自动识别不可用')throw Error('detector failed')
    await sleep(20)
  }
  // Stopping can abort a subsequent out-of-window request while Chrome reports its version.
  const completed=rows.slice()
  el('start').click()
  clearInterval(timer)
  const info=await navigator.userAgentData.getHighEntropyValues(['fullVersionList'])
  const chrome=info.fullVersionList.find(b=>b.brand==='Google Chrome')?.version||navigator.userAgent
  return {chrome,timeOrigin:performance.timeOrigin,unexpected,rows:completed}
}

const read=path=>readFile(new URL('../../web/'+path,import.meta.url))
const html=(await read('templates/camera.html')).toString().replace('{{.Mobile}}','').replace('{{.Behavior}}','')
  .replace('<script type="module" src="/vision/camera.mjs"></script>','')
const modules=new Map()
for(const name of ['camera','health','detection','outbox','camera-theme','incident','tracking','inference','behavior',
  'worker','ort.wasm.min','ort-wasm-simd-threaded']){
  modules.set('/vision/'+name+'.mjs',await read('vision/'+name+'.mjs'))
}
for(const file of ['ort-wasm-simd-threaded.wasm','yolov8n.onnx'])modules.set('/vision/'+file,await read('vision/'+file))
assert.equal(createHash('sha256').update(modules.get('/vision/yolov8n.onnx')).digest('hex'),baseline.modelSHA256)
const config=baseline.sampling
const summary=[],metrics=[]
for(const setting of config.cases){
  const args=JSON.stringify({...config,...setting,rule:baseline.rule})
  const {rows,chrome,timeOrigin,unexpected}=JSON.parse(await runChrome(
    html.replace('<body ',`<body data-test='${args}' `),modules,exercise))
  const start=rows[config.warmup].sampleMs,end=start+config.windowMs
  const stats={...setting,chrome,timeOrigin,...samplingSummary(rows,start,end)}
  summary.push(stats)
  console.log(JSON.stringify(stats))
  for(const [i,row] of rows.entries()){
    const phase=i<config.warmup?'warmup':row.sampleMs<end?'window':'after'
    metrics.push({...setting,phase,...row})
    assert.equal(row.width,config.width)
    assert.equal(row.height,config.height)
    assert.ok(!i||row.seq>rows[i-1].seq&&row.sampleMs>=rows[i-1].finishedMs)
    assert.ok(row.frameMs<=row.sampleMs&&row.sampleMs<=row.detectMs&&row.detectMs<=row.resultMs,JSON.stringify(row))
    assert.ok(Number.isFinite(row.modelMs)&&row.modelMs>=0&&row.modelMs<=row.resultMs-row.detectMs+1)
    assert.equal(row.people,0)
    assert.equal(row.status,'accepted')
  }
  assert.equal(unexpected,0)
  assert.ok(stats.attempts>1)
}
await saveRun('sampling',{chrome:summary[0].chrome,startedUTC:new Date(summary[0].timeOrigin).toISOString()},metrics,summary)
