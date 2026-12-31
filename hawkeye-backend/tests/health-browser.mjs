import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {runChrome} from './chrome.mjs'

// Exercise the real camera page, frame sampling and outbox. No physical camera,
// model, credentials or external endpoints. Drive the 10s heartbeat explicitly.
async function exercise(){
  const el=id=>document.getElementById(id)
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const check=(ok,message)=>{if(!ok)throw Error(message)}
  async function wait(condition,label){
    for(let i=0;i<200;i++){
      if(condition())return
      await sleep(20)
    }
    throw Error('timeout: '+label+' '+el('state').textContent+' '+el('sync').textContent)
  }
  const realFetch=window.fetch,interval=window.setInterval,now=Date.now
  let beat,report,online=false,offset=0,hidden=false,frozen=false,blocked=false,resume,uploads=0
  let rejectEmpty=true,failed=false,track
  const source=document.createElement('canvas')
  const ctx=source.getContext('2d')
  interval(()=>{if(!frozen)ctx.fillRect(0,0,100,100)},70)
  navigator.mediaDevices.getUserMedia=async()=>{
    const stream=source.captureStream(12)
    track=stream.getVideoTracks()[0]
    return stream
  }
  Object.defineProperty(navigator,'onLine',{get:()=>online})
  Object.defineProperty(document,'hidden',{get:()=>hidden})
  window.setInterval=(fn,ms)=>ms===10000?(beat=fn):interval(fn,ms)
  Date.now=()=>now()+offset
  window.Worker=class {
    constructor(){queueMicrotask(()=>this.onmessage({data:{ready:true}}))}
    postMessage(){
      const reply=()=>this.onmessage({data:failed?{error:true}:{boxes:[]}})
      if(blocked)resume=reply
      else queueMicrotask(reply)
    }
    terminate(){}
  }
  document.cookie='csrf=test'
  window.fetch=async(path,options)=>{
    if(path==='/api/session')return Response.json({account:'test',role:'admin'})
    if(path==='/api/heartbeat'){
      report=JSON.parse(options.body)
      if(report.state==='idle'&&!report.queue_length&&rejectEmpty){
        rejectEmpty=false
        return new Response(null,{status:503})
      }
      return new Response(null,{status:204})
    }
    if(path==='/upload')return Response.json({id:++uploads,request_id:options.body.get('request_id'),rule:{}})
    return realFetch(path,options)
  }
  const pulse=async state=>{
    report=null
    await beat()
    check(report?.state===state,'expected '+state+', received '+JSON.stringify(report))
    return report
  }
  const {sampleEvents,cameraDiagnostics}=await import('/vision/camera.mjs')
  const samples=[]
  sampleEvents.addEventListener('sample',e=>samples.push(e.detail))
  await wait(()=>beat&&!el('start').disabled,'monitor')
  await beat()
  check(!report,'unused camera registered')
  el('start').click()
  await wait(()=>el('stats').textContent==='未检测到人员','empty scene')
  await sleep(600)
  const first=await pulse('active')
  check(samples[0]?.status==='accepted'&&samples[0].modelMs===null,'missing accepted sample')
  check(first.last_frame_ms&&first.last_inference_ms,'missing diagnostics')
  blocked=true
  await wait(()=>resume,'worker blocked')
  offset+=9000
  await sleep(650)
  const late=await pulse('inference_stale')
  check(late.last_frame_ms>first.last_frame_ms&&late.last_inference_ms>=first.last_inference_ms,'stale sample')
  frozen=true
  await sleep(650)
  offset+=4000
  const stalled=await pulse('stalled')
  check(stalled.last_inference_ms===late.last_inference_ms,'invented inference')
  el('snap').click()
  check(el('notice').textContent.includes('等待新画面'),'manual capture accepted a frozen frame')
  hidden=true
  document.dispatchEvent(new Event('visibilitychange'))
  await sleep(10)
  await pulse('paused')
  blocked=hidden=false
  document.dispatchEvent(new Event('visibilitychange'))
  await sleep(10)
  check(report.state==='starting','false interruption while waiting for the first resumed frame')
  frozen=false
  resume()
  await sleep(1200)
  const recovered=await pulse('active')
  check(recovered.last_inference_ms>stalled.last_inference_ms&&recovered.last_frame_ms>stalled.last_frame_ms,'no fresh inference')
  check(samples.some(s=>s.status==='interrupted')&&samples.at(-1).status==='accepted','stale result reused')
  check(!uploads,'empty scene produced an upload')
  el('snap').click()
  await wait(()=>el('sync').textContent.includes('本机待传 1 张'),'offline capture')
  el('start').click()
  const pending=await pulse('idle')
  const stopped=cameraDiagnostics()
  check(stopped.mode==='idle'&&!stopped.frameMs&&!stopped.inferenceMs&&stopped.lastFrameMs&&
    stopped.lastInferenceMs&&stopped.attempts>0&&stopped.pending===1&&stopped.oldestMs&&stopped.missed===0,'stopped diagnostics')
  check(pending.queue_length===1&&pending.oldest_ms>0,'missing pending capture')
  online=true
  window.dispatchEvent(new Event('online'))
  await wait(()=>uploads===1&&el('sync').textContent.includes('本机无待传'),'delivery')
  const cleared=await pulse('idle')
  check(cleared.queue_length===0&&cleared.oldest_ms===0,'missing final empty heartbeat')
  check(el('heartbeat').textContent.includes('未确认'),'503 incorrectly acknowledged')
  await pulse('idle')
  report=null
  await beat()
  check(!report,'idle camera kept sending')
  // Accelerate only the inference deadline, leaving the real camera loop intact.
  const timeout=window.setTimeout
  window.setTimeout=(fn,ms,...args)=>timeout(fn,ms===15000?80:ms,...args)
  blocked=true
  el('tracking').click()
  el('start').click()
  await wait(()=>el('notice').textContent.includes('推理超时'),'worker timeout')
  await pulse('degraded')
  check(samples.at(-1).status==='failed'&&samples.at(-1).resultMs===null,'timeout counted as inference')
  resume()
  el('snap').click()
  await wait(()=>uploads===2,'manual fallback after timeout')
  el('start').click()
  window.setTimeout=timeout
  blocked=false
  failed=true
  el('start').click()
  await wait(()=>el('state').textContent==='自动识别不可用','failed worker')
  const degraded=await pulse('degraded')
  check(!cameraDiagnostics().inferenceMs&&cameraDiagnostics().lastInferenceMs===stopped.lastInferenceMs,'previous run counted as healthy')
  check(degraded.last_frame_ms>0&&!degraded.last_inference_ms,'reused a previous run result')
  track.dispatchEvent(new Event('ended'))
  const ended=await pulse('stalled')
  check(ended.last_frame_ms===degraded.last_frame_ms,'lost last frame at disconnect')
  navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('denied','NotAllowedError')}
  el('start').click()
  await wait(()=>el('notice').textContent.includes('NotAllowedError'),'denied restart')
  const retry=await pulse('stalled')
  check(retry.last_frame_ms===ended.last_frame_ms&&el('snap').disabled,'failed retry erased the outage')
  // A different login can also arrive while the permission dialog is open.
  navigator.mediaDevices.getUserMedia=async()=>{
    document.cookie='csrf=replaced'
    const stream=source.captureStream(12)
    track=stream.getVideoTracks()[0]
    return stream
  }
  el('start').click()
  await wait(()=>el('start').disabled,'changed session during camera permission')
  check(track.readyState==='ended'&&!document.querySelector('video').srcObject,'kept unauthorized stream')
  // Exercise the earlier guard independently of the disabled button.
  el('start').disabled=false
  let opened=false
  navigator.mediaDevices.getUserMedia=async()=>{opened=true;throw Error()}
  el('start').click()
  check(!opened&&el('start').disabled,'old tab opened camera after identity changed')
}

test('Chrome reports frame and inference interruptions, pause, recovery and final queue drain',async()=>{
  const read=path=>readFile(new URL('../web/'+path,import.meta.url),'utf8')
  const html=(await read('templates/camera.html')).replace('{{.Mobile}}','').replace('{{.Behavior}}','')
    .replace('<script type="module" src="/vision/camera.mjs"></script>','')
  const modules=new Map()
  for(const name of ['camera','health','detection','outbox','camera-theme','incident','tracking','inference','behavior']){
    const path='vision/'+name+'.mjs'
    modules.set('/'+path,await read(path))
  }
  await runChrome(html,modules,exercise)
})
