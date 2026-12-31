import {footPoint,observation,riskLabel} from './incident.mjs'
import {outbox,NotStoredError} from './outbox.mjs'
import {cameraMode,cameraStates} from './health.mjs'
import {Presence,restMs,inZone} from './detection.mjs'
import {LocalDetector} from './inference.mjs'
import {Behavior} from './behavior.mjs'
import {Tracker} from './tracking.mjs'

// Local diagnostics only. No frame data, device identifiers, persistence or heartbeat changes.
export const sampleEvents=new EventTarget()

const randomID=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('')
const el = id => document.getElementById(id)
const video = document.querySelector('video')
const overlay = document.querySelector('canvas')
const start = el('start'), snap = el('snap'), auto = el('auto'), preview = el('preview')
const eco = el('eco'), strict = el('strict'), timing = el('timing')
const tracking=el('tracking'),rate=el('rate')
const behavior=el('behavior')
const profile=JSON.parse(document.body.dataset.behavior||'null')
const usesBehavior=()=>auto.checked&&tracking.checked&&profile&&behavior.checked
const state = el('state'), stats = el('stats'), network = el('network')
const mobile = document.body.dataset.mobile
const id = mobile || new URLSearchParams(location.search).get('id') || 'WEB-01'
el('device').textContent = id
if (window.top !== window) el('back').hidden = true
if (location.search.includes('key=')) history.replaceState(null,'','/camera?id='+encodeURIComponent(id))

const zone = el('zone'), dwell = el('dwell'), map = el('map')
const edges = ['left','top','right','bottom'].map(el)
const presets = {left:[0,0,50,100],right:[50,0,100,100],lower:[0,50,100,100],center:[25,25,75,75]}
const zoneHelp = el('zoneHint').textContent
function readZone() {
  if (usesBehavior() || !auto.checked || zone.value === 'all') return null
  const [left,top,right,bottom] = edges.map(input=>input.valueAsNumber/100)
  if (edges.some(input=>!input.validity.valid) || !(left<right && top<bottom)) return false
  return {left,top,right,bottom}
}
function showZone() {
  const bounds = readZone()
  el('region').hidden = bounds === null
  el('rect').hidden = !bounds
  el('zoneHint').textContent = bounds === false ? '请输入 0 至 100 的整数。左边界需小于右边界，上边界需小于下边界。' : zoneHelp
  if (!bounds) return
  const {left,top,right,bottom} = bounds
  Object.assign(el('rect').style,{
    left:left*100+'%',top:top*100+'%',width:(right-left)*100+'%',height:(bottom-top)*100+'%'
  })
}
function setBounds(values) {
  edges.forEach((input,i)=>input.value=values[i])
  showZone()
}
function lockRules(locked) {
  for (const control of [auto,eco,strict,zone,dwell,tracking,rate,behavior,...edges]) control.disabled = locked
  map.classList.toggle('locked',locked)
  drag = null
}
let drag
function point(event) {
  const r = map.getBoundingClientRect()
  const pct = v=>Math.max(0,Math.min(100,Math.round(v*100)))
  return [pct((event.clientX-r.left)/r.width),pct((event.clientY-r.top)/r.height)]
}
map.onpointerdown = e=>{
  if (zone.disabled || !e.isPrimary || e.button !== 0) return
  map.setPointerCapture(e.pointerId)
  drag = {id:e.pointerId,origin:point(e)}
}
map.onpointermove = e=>{
  if (!drag || drag.id !== e.pointerId) return
  const [x,y] = drag.origin, [u,v] = point(e)
  if (x===u || y===v) return
  zone.value = 'custom'
  setBounds([Math.min(x,u),Math.min(y,v),Math.max(x,u),Math.max(y,v)])
}
map.onlostpointercapture = ()=>{drag=null}
zone.onchange = ()=>{
  if (presets[zone.value]) setBounds(presets[zone.value])
  else if (zone.value==='custom' && !readZone()) setBounds(presets.center)
  describe()
}
for (const input of edges) input.oninput = ()=>{zone.value='custom';showZone()}
dwell.onchange = ()=>describe()

let current,queue,disconnected,needsIdle=false
const csrf=()=>document.cookie.split('; ').find(part=>part.startsWith('csrf='))?.slice(5)
const pinned=csrf()
// Never borrow a newly logged-in user's CSRF token for old-tab captures.
const headers=mobile?{'X-Hawkeye-Mobile':'1',Accept:'application/json'}:
  {'X-CSRF-Token':pinned||'',Accept:'application/json'}
function denied(){
  stop()
  start.disabled=true
  tell(mobile?'授权失效，请返回手机配对页。':'会话或设备授权失效，请用原账号登录并重新打开本设备。',true)
}
function report(message,count,held=0){
  // A restored outbox can finish between two heartbeat ticks.
  if(count)needsIdle=true
  el('sync').textContent=message
  el('discard').hidden=!count
  el('clearHeld').hidden=!held
}
async function send(item){
  if(!mobile&&csrf()!==pinned)return {status:401}
  const form=makeForm(item)
  form.append('request_id',item.key)
  form.append('captured_ms',String(item.captured))
  const controller=new AbortController()
  const timer=setTimeout(()=>controller.abort(),12000)
  try{
    const response=await fetch('/upload',{method:'POST',headers,body:form,signal:controller.signal})
    const result={status:response.status,redirected:response.redirected,
      retryAfter:Number(response.headers.get('Retry-After'))}
    if(response.ok&&!response.redirected){
      try{result.ack=await response.json()}
      catch(err){
        // Unreadable successful replies need review. Network loss still retries.
        if(!(err instanceof SyntaxError))throw err
      }
    }
    return result
  }finally{clearTimeout(timer)}
}
async function initialize(){
  let account=null
  if(mobile){
    el('back').href='/'
    el('back').textContent='配对状态'
  }else{
    if(!pinned)return denied()
    const r=await fetch('/api/session',{cache:'no-store',signal:AbortSignal.timeout(10000)})
    if(r.redirected||r.status===401||r.status===403)return denied()
    if(!r.ok)throw Error()
    const session=await r.json()
    if(csrf()!==pinned||!session.account||session.role!=='admin')return denied()
    if(session.receipts===false){
      el('persistence').hidden=true
      report('兼容模式，抓拍仅在线提交。已有待传照片需恢复回执功能后再补传。',0)
      start.disabled=false
      return
    }
    account=session.account
  }
  queue=await outbox({account,id,send,report,denied,
    onSaved:(result,kind,runID)=>saved(current?.id===runID?current:null,result,kind==='manual')})
  for(const key of ['discard','clearHeld']){
    el(key).onclick=async()=>{
      const held=key==='clearHeld'
      if(!confirm('清除本设备'+(held?'需人工处理的':'全部待传')+'照片？操作不可撤销，正在发送的照片仍可能送达。'))return
      try{await queue.discard(held)}
      catch{tell('清除失败，请检查本机存储。',true)}
    }
  }
  start.disabled=false
  monitor()
}

function monitor(){
  let sending=false,lastBeat=0,repeat=false
  const label=el('heartbeat')
  async function beat(){
    if(start.disabled)return
    if(sending){repeat=true;return}
    if(!mobile&&csrf()!==pinned)return queue.pause()
    const {count,oldest}=queue.stats
    // Opening a camera configuration page must not register a phantom device.
    if(!mobile&&!current&&!needsIdle&&!count&&!disconnected)return
    const changed=current?.lastFrame||disconnected?.lastFrame||0
    const mode=disconnected?'stalled':cameraMode(current,document.hidden,auto.checked,readable(),changed,Date.now())
    // Retry the final empty heartbeat even after stopping or reloading offline.
    if(mode!=='idle'||count)needsIdle=true
    const body={device_id:id,state:mode,last_frame_ms:changed,last_inference_ms:current?.lastResult||disconnected?.lastResult||0,
      queue_length:count,oldest_ms:oldest}
    const extra=mobile?{'X-Camera-State':mode,'X-Last-Frame-Ms':String(changed),
      'X-Last-Inference-Ms':String(body.last_inference_ms),'X-Queue-Length':String(count),'X-Oldest-Ms':String(oldest)}:
      {'Content-Type':'application/json'}
    sending=true
    try{
      const r=await fetch(mobile?'/beat':'/api/heartbeat',{method:'POST',headers:{...headers,...extra},
        body:mobile?undefined:JSON.stringify(body),signal:AbortSignal.timeout(7000)})
      if(r.redirected||r.status===401||r.status===403)return queue.pause()
      if(!r.ok)throw Error()
      lastBeat=Date.now()
      if(mode==='idle'&&!count)needsIdle=false
      label.textContent=cameraStates[mode]+' · 最近心跳 '+new Date(lastBeat).toLocaleTimeString()
    }catch{
      label.textContent='心跳未确认，请检查现场服务与网络'+(lastBeat?'，上次成功 '+new Date(lastBeat).toLocaleTimeString():'')
    }finally{
      sending=false
      if(repeat){repeat=false;beat()}
    }
  }
  setInterval(beat,10000)
  document.addEventListener('visibilitychange',beat)
  window.addEventListener('online',beat)
  beat()
}
function tell(message, warn=false) {
  el('notice').textContent = message
  el('notice').classList.toggle('warn',warn)
}
function canvas(width,height) {
  const c = document.createElement('canvas')
  c.width = width
  c.height = height
  return c
}
function frame(size, c = document.createElement('canvas')) {
  const scale = Math.min(1,size/Math.max(video.videoWidth,video.videoHeight))
  const width = Math.round(video.videoWidth*scale), height = Math.round(video.videoHeight*scale)
  if (c.width !== width) c.width = width
  if (c.height !== height) c.height = height
  c.getContext('2d').drawImage(video,0,0,c.width,c.height)
  return c
}
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms))
const valid = run => run === current && !document.hidden
const readable = () => video.readyState >= 2 && video.videoWidth && !video.paused

// Page-local measurements survive a stop. Only current-run times determine health.
let lastFrameMs=null,lastInferenceMs=null,attempts=0
export function cameraDiagnostics(){
  const now=Date.now()
  return {now,elapsedMs:performance.now(),attempts,lastFrameMs,lastInferenceMs,
    mode:disconnected?'stalled':cameraMode(current,document.hidden,auto.checked,readable(),current?.lastFrame,now),
    frameMs:current?.lastFrame||null,inferenceMs:current?.lastResult||null,
    ...queue?.diagnostics}
}

// A playing media clock alone does not prove a new frame was delivered.
// Use the same frame sequence for monitoring, inference and preview.
const freshFrame=run=>readable()&&!run.waitingSince&&Date.now()-run.lastFrame<=3000
function trackFrames(run){
  const mark=()=>{
    if(valid(run)&&readable()){
      run.waitingSince=0
      lastFrameMs=run.lastFrame=Date.now()
      run.frameTime=performance.now()
      if(++run.frames===1 && run.playing)snap.disabled=false
    }
  }
  if(video.requestVideoFrameCallback){
    const next=()=>{
      if(current!==run)return
      mark()
      run.callback=video.requestVideoFrameCallback(next)
    }
    run.callback=video.requestVideoFrameCallback(next)
  }else{
    let previous=-1
    run.poll=setInterval(()=>{
      if(!valid(run)||!readable()||video.currentTime===previous)return
      previous=video.currentTime
      mark()
    },200)
  }
}

function makeForm({kind,count,blob,observed}) {
  const live=kind==='stream'
  const form = new FormData()
  form.append('device_id',id)
  form.append('image',blob,live?'preview.jpg':'evidence.jpg')
  if (live) form.append('mode','stream')
  else form.append('capture_source',kind)
  if (kind === 'detector') {
    form.append('person_count',String(count))
    if(observed)form.append('observation',observed)
  }
  return form
}

async function upload(run, image, kind, count, observed, captured=Date.now()) {
  const live = kind === 'stream'
  const blob = await new Promise(resolve => image.toBlob(resolve,'image/jpeg',live ? .55 : .9))
  if (!blob || !valid(run) || (live && !preview.checked)) throw Error('上传已暂停')
  const item={kind,count,blob,captured,runID:run.id,observed}
  if (queue && !live) {
    await queue.enqueue(item)
    return
  }
  const form=makeForm(item)
  if (!mobile && csrf()!==pinned) throw Error('请重新登录')
  const controller = new AbortController()
  const timeout = setTimeout(()=>controller.abort(),live?4500:10000)
  run.requests.add(controller)
  try {
    const response = await fetch(live?'/api/preview':'/upload',{
      method:'POST',body:form,signal:controller.signal,
      headers
    })
    if (response.status === 401 || response.status === 403) throw Error('请检查登录状态和设备权限')
    if (response.status === 429) throw Error('达到上传限额，请稍后再试')
    if (!response.ok) throw Error('服务响应异常 '+response.status)
    if (!live) return await response.json()
  } finally {
    clearTimeout(timeout)
    run.requests.delete(controller)
  }
}

function saved(run,result,manual){
    if (run && !manual) el('detail').textContent = '本次自动抓拍 '+(++run.saved)+' 张'
    const alert = result.rule.status === 'alert'
    const rule=result.rule
    if(run && !manual && run.episode && rule.observation?.episode_id===run.episode && rule.policy?.merge_seconds){
      run.followUntil=run.began+rule.policy.merge_seconds*1000
    }
    tell('最近记录 · '+new Date().toLocaleTimeString()+' · '+(alert?riskLabel(rule)+' · 已保存':'已保存')+' #'+result.id+' · '+result.rule.reason+(result.rule.delayed?' · 迟到补传':'')+(result.rule.clock_skew?' · 请核对时钟':''),alert)
}

async function capture(run, image, count, observed, captured, retry) {
  const manual = count === undefined
  if (manual) snap.disabled = true
  if (!manual) tell('检测到 '+count+' 人，正在保存抓拍…')
  try {
    const result = await upload(run,image,manual?'manual':'detector',count,observed,captured)
    if (current !== run) return
    if (result) saved(run,result,manual)
  } catch (e) {
    if (current === run) {
      if(e instanceof NotStoredError){
        // A queued capture keeps its latch even if the server reply is lost.
        const rearmed=retry?.(performance.now()+5000)
        tell('本机未保存 · '+e.message+(rearmed?'。仍满足条件时将重新抓拍。':'。必要时请手动补拍。'),true)
      }else tell('未确认保存 · '+e.message+'。请核对记录，必要时手动补拍。',true)
    }
  } finally {
    if (current === run && manual) snap.disabled = false
  }
}

const busyQueue=()=>queue&&['near','full'].includes(queue.stats.pressure)
async function share(run) {
  let failures = 0, shared = 0
  const thumbnail = canvas(0,0)
  while (current === run) {
    if (preview.checked && busyQueue()) {
      network.textContent='待传较多，暂停预览，队列回落后恢复'
    } else if (valid(run) && preview.checked && freshFrame(run) && run.frames!==shared) {
      shared=run.frames
      try {
        await upload(run,frame(640,thumbnail),'stream')
        failures = 0
        if (current === run && preview.checked) network.textContent = '正在共享 · 预览帧不保存'
      } catch (e) {
        if (current !== run) return
        if (preview.checked) network.textContent = e.message+' · 预览稍后重试'
        failures++
      }
    }
    await sleep(failures?Math.min(15000,500*2**failures):(run.eco ? 1000 : 500))
  }
}

function interrupt(run){
  run.presence.interrupt()
  run.tracker?.interrupt()
}

function trackSample(run,draw,image,scale,sample){
  const {visible,alerts,lost,points,overflow,events,groups}=run.tracker.observe(sample)
  if(run.tracker.behavior){
    draw.strokeStyle='#ffd281'
    draw.setLineDash([9/scale,5/scale])
    for(const rule of profile.rules){
      const [x,y,u,v]=rule.line||rule.zone
      if(rule.zone)draw.strokeRect(x*image.width,y*image.height,(u-x)*image.width,(v-y)*image.height)
      else{
        draw.beginPath()
        draw.moveTo(x*image.width,y*image.height)
        draw.lineTo(u*image.width,v*image.height)
        draw.stroke()
      }
    }
    draw.setLineDash([])
  }
  draw.strokeStyle=draw.fillStyle='#73e6c7'
  draw.font='bold '+Math.round(17/scale)+'px system-ui'
  const labels=[...groups]
  for(const {id,box,elapsed,alerted} of visible){
    const [l,t,r,b]=box
    draw.strokeRect(l*image.width,t*image.height,(r-l)*image.width,(b-t)*image.height)
    draw.fillText('#'+id,l*image.width,Math.max(20/scale,t*image.height-5/scale))
    labels.push('#'+id+(alerted?' 已触发':' '+(elapsed/1000).toFixed(1)+' 秒'))
  }
  if(overflow)labels.push('跟踪容量已满，可能漏报')
  stats.textContent=[...labels,...lost.map(id=>'#'+id+' 暂时丢失')].join(' · ')||'未检测到范围内人员'
  for(const {track,behavior} of [...events,...alerts.map(track=>({track}))]){
    if(behavior?.crowd&&profile.behavior_frame)behavior.frame=[sample.width,sample.height]
    const observed=observation(randomID(),points,track&&{session_id:run.session,...track},behavior)
    // A one-off crossing cannot be recreated from a later frame.
    const retry=behavior||!track?null:at=>run.tracker.retryAfterMiss(track.track_id,at)
    capture(run,image,points.length,observed,run.lastSample,retry)
  }
}

async function watch(run) {
  // toBlob snapshots the evidence before the next sample reuses this canvas.
  const source = canvas(0,0)
  const input = canvas(640,640)
  const ctx = input.getContext('2d',{willReadFrequently:true})
  const draw = overlay.getContext('2d')
  state.textContent = '加载本地模型'
  try {
    run.detector=new LocalDetector()
    await run.detector.start()
    run.loading=false
    run.readyAt=Date.now()
    let sampled = 0, lastFrame = performance.now()
    while (current === run) {
      if (!valid(run) || !freshFrame(run) || run.frames === sampled) {
        if (valid(run) && performance.now()-lastFrame > 3000) {
          state.textContent = '画面中断'
          stats.textContent = '等待新画面'
          timing.textContent = ''
          draw.clearRect(0,0,overlay.width,overlay.height)
          interrupt(run)
        }
        await sleep(run.fps>2?20:200)
        continue
      }
      sampled = run.frames
      run.lastSample=run.lastFrame
      const frameMs=run.frameTime,ms=Math.round(frameMs),width=video.videoWidth,height=video.videoHeight
      const expected=run.tracker?.behavior&&profile.behavior_frame
      if(expected&&(expected[0]!==width||expected[1]!==height)){
        run.frameError='画幅 '+width+' × '+height+' 与标定 '+expected.join(' × ')+' 不符'
        throw Error(run.frameError)
      }
      lastFrame = performance.now()
      const revision = run.revision
      const image = frame(1280,source)
      const scale = 640/Math.max(image.width,image.height)
      const dx = (640-image.width*scale)/2, dy = (640-image.height*scale)/2
      ctx.fillStyle = '#727272'
      ctx.fillRect(0,0,640,640)
      ctx.drawImage(image,dx,dy,image.width*scale,image.height*scale)
      const pixels = ctx.getImageData(0,0,640,640).data.buffer
      const detectMs=performance.now()
      let result,finished
      const reportSample=status=>sampleEvents.dispatchEvent(new CustomEvent('sample',{detail:{
        seq:sampled,frameMs,sampleMs:lastFrame,detectMs,resultMs:result?finished:null,
        finishedMs:finished,modelMs:result?.modelMs??null,status,width,height,
        people:result?.boxes.length??null
      }}))
      try{
        attempts++
        result=await run.detector.detect(pixels)
      }catch(error){
        finished=performance.now()
        reportSample(current===run?'failed':'interrupted')
        throw error
      }
      finished=performance.now()
      if (!valid(run) || run.revision !== revision) {
        reportSample('interrupted')
        continue
      }
      const {boxes,weak}=result
      const elapsed = finished-lastFrame
      if (overlay.width !== image.width) overlay.width = image.width
      if (overlay.height !== image.height) overlay.height = image.height
      draw.clearRect(0,0,overlay.width,overlay.height)
      if (elapsed > 3000 || (run.tracker && performance.now()-ms>3000)) {
        reportSample('stale')
        interrupt(run)
        state.textContent = '识别延迟过高'
        stats.textContent = '已跳过过期画面'
        timing.textContent = '画面延迟超过 3 秒，请降低设备负载'
        await sleep(500)
        continue
      }
      draw.lineWidth = 3/scale
      if (run.zone) {
        const {left,top,right,bottom} = run.zone
        draw.strokeStyle = '#ffd281'
        draw.setLineDash([9/scale,5/scale])
        draw.strokeRect(left*image.width,top*image.height,(right-left)*image.width,(bottom-top)*image.height)
        draw.setLineDash([])
      }
      lastInferenceMs=run.lastResult=Date.now()
      state.textContent = '本机识别中'
      timing.textContent = (run.eco ? '低负载' : '标准')+' · 最近一帧 '+Math.round(elapsed)+' 毫秒'
      if(run.tracker){
        if(run.tracker.behavior)timing.textContent+=' · '+width+' × '+height
        const interval=ms-run.tracker.ms
        if(interval>0&&interval<=3000)timing.textContent+=' · 采样间隔 '+interval+' 毫秒'
        trackSample(run,draw,image,scale,{seq:sampled,ms,width,height,boxes:[...boxes,...weak],dx,dy})
        reportSample('accepted')
        await sleep(restMs(performance.now()-lastFrame,run.eco,run.fps))
        continue
      }
      const points=[]
      for (const b of boxes) {
        const inside = inZone(b,run.zone,dx,dy)
        if (inside) points.push(footPoint(b,dx,dy))
        draw.strokeStyle = inside?'#73e6c7':'#93a4af'
        draw.strokeRect((b.x-dx)/scale,(b.y-dy)/scale,b.w/scale,b.h/scale)
      }
      const count=points.length
      const trigger = run.presence.observe(count,lastFrame)
      const p = run.presence
      if (count) {
        const remaining = Math.ceil((p.dwellMs-(lastFrame-p.since))/1000)
        const progress = p.occupied ? '' : remaining>0 ? ' · 还需 '+remaining+' 秒' : ' · 确认中'
        stats.textContent = (run.zone?'区域内 ':'画面中有 ')+count+' 人'+progress
      } else {
        stats.textContent = p.occupied?'正在确认离场':boxes.length?'人员在区域外':'未检测到人员'
      }
      if(trigger){
        run.episode=randomID()
        run.began=Date.now()
        run.followUntil=0
        run.high=count
        run.additional=0
      }
      // Only an explicit server merge window enables follow-up evidence.
      // Limit growth bursts and never associate positions across frames.
      const growth=p.occupied && count>run.high && Date.now()<run.followUntil && run.additional<4 && !busyQueue()
      if(trigger||growth){
        if(growth){run.high=count;run.additional++}
        const episode=run.episode
        const retry=trigger?at=>{
          if(run.episode!==episode||!p.occupied)return false
          p.retryAfterMiss(at)
          return true
        }:null
        capture(run,image,count,observation(episode,points),undefined,retry)
      }
      reportSample('accepted')
      await sleep(restMs(performance.now()-lastFrame,run.eco))
    }
  } catch (e) {
    if (current !== run) return
    run.failed=true
    interrupt(run)
    timing.textContent = ''
    run.detector?.close()
    overlay.width = 0
    state.textContent = '自动识别不可用'
    stats.textContent = (run.frameError?run.frameError+'，':'')+'仅可手动抓拍'
    tell(run.frameError?'请停止采集，核对机位、方向和分辨率后重新启动。':
      e.message+'。请停止后重试，或检查浏览器 WebAssembly 支持。',true)
  }
}

function stop() {
  const run = current
  current = null
  if(run?.callback!=null)video.cancelVideoFrameCallback(run.callback)
  clearInterval(run?.poll)
  run?.detector?.close()
  run?.stream?.getTracks().forEach(t=>t.stop())
  run?.requests.forEach(r=>r.abort())
  video.srcObject = null
  overlay.width = 0
  el('idle').hidden = false
  lockRules(false)
  timing.textContent = ''
  snap.disabled = true
  start.classList.remove('on')
  state.textContent = '未启动'
  stats.textContent = '等待画面'
  network.textContent = '关闭时只上传抓拍图片'
  start.textContent = auto.checked?'开始值守':'开启相机'
}

start.onclick = async () => {
  if (current) { stop(); return }
  if (!mobile && csrf()!==pinned) return queue?queue.pause():denied()
  if (!/^[\w:-]{1,50}$/.test(id)) return tell('请检查设备编号',true)
  if (!navigator.mediaDevices?.getUserMedia) return tell('请用 HTTPS 或本机 localhost 打开，并允许摄像头访问。',true)
  const bounds = readZone()
  if (bounds === false) return tell('预警范围无效，请检查四个边界。',true)
  // A denied attempt to reopen a disconnected camera is still an outage.
  const outage=disconnected
  disconnected=null
  const run = current = {id:Date.now(),saved:0,lastResult:0,lastFrame:0,frames:0,loading:auto.checked,
    waitingSince:Date.now(),requests:new Set(),zone:bounds,revision:0,
    presence:new Presence(strict.checked,Number(dwell.value)*1000),eco:auto.checked && eco.checked}
  if(auto.checked&&tracking.checked){
    run.tracker=new Tracker({strict:strict.checked,dwellMs:Number(dwell.value)*1000,zone:bounds,
      behavior:usesBehavior()?new Behavior(profile):null})
    run.session=randomID()
    run.fps=eco.checked?1:Number(rate.value)
  }
  el('detail').textContent = '本次自动抓拍 0 张'
  lockRules(true)
  start.classList.add('on')
  start.textContent = '停止'
  state.textContent = '请求摄像头权限'
  try {
    const [width,height]=(usesBehavior()&&profile.behavior_frame)||[1280,720]
    const stream = await navigator.mediaDevices.getUserMedia({audio:false,video:{
      facingMode:{ideal:'environment'},width:{ideal:width},height:{ideal:height}
    }})
    if (current !== run) {stream.getTracks().forEach(t=>t.stop());return}
    run.stream = stream
    if (!mobile && csrf()!==pinned) return queue?queue.pause():denied()
    stream.getVideoTracks()[0].onended = ()=>{
      if (current !== run) return
      disconnected={lastFrame:run.lastFrame,lastResult:run.lastResult}
      stop()
      state.textContent='画面中断'
      tell('摄像头已断开，请重新启动。',true)
    }
    trackFrames(run)
    video.srcObject = stream
    await video.play()
    if (current !== run) return
    run.playing=true
    snap.disabled = !run.frames
    el('idle').hidden = true
    state.textContent = '手动模式'
    stats.textContent = auto.checked?'准备识别':'相机已开启'
    tell(auto.checked?'仅在前台自动识别，首次加载模型可能稍慢。':'手动模式已开启，不自动预警。')
    share(run)
    if (auto.checked) watch(run)
  } catch (error) {
    if (current !== run) return
    disconnected=outage
    stop()
    tell('无法开启摄像头，请检查权限和设备占用。'+error.name,true)
  }
}
function describe() {
  start.textContent = auto.checked?'开始值守':'开启相机'
  el('options').hidden = !auto.checked
  showZone()
  const count = strict.checked?'三':'两'
  const scope = zone.value==='all'?'画面':'区域'
  const wait = dwell.value==='0'?'':'且停留满 '+dwell.value+' 秒'
  el('rateRow').hidden=!tracking.checked||eco.checked
  el('behaviorRow').hidden=!profile||!tracking.checked
  zone.parentElement.hidden=dwell.parentElement.hidden=!!usesBehavior()
  if(usesBehavior()){
    const names={dwell:'入区停留',loiter:'疑似徘徊',crowd:'区域聚集',cross:'越线'}
    const rules=profile.rules.map(r=>{
      if(r.line)return r.direction==='both'?'双向越线':'逆行（'+(r.direction==='positive'?'负侧到正侧':'正侧到负侧')+'）'
      return names[r.behavior]+(r.min_people>1?' ≥ '+r.min_people+' 人':'')+' '+(r.hold_ms||0)/1000+' 秒'
    })
    const size=profile.behavior_frame?' · '+profile.behavior_frame.join(' × '):' · 未限定画幅'
    el('rule').textContent='标定 '+profile.calibration+size+'。全画面跟踪，每秒最多 '+(eco.checked?1:rate.value)+' 帧。'+rules.join('、')+'。仅统计可见人员，提醒需人工复核。'
    return
  }
  if(auto.checked&&tracking.checked){
    el('rule').textContent='每秒最多 '+(eco.checked?1:rate.value)+' 帧。'+scope+'内逐人连续确认'+count+'次'+wait+'后各抓拍一次，附触发前轨迹。编号仅限本次采集。遮挡或交叉可能导致错认、重复或漏报。'
    return
  }
  const frequency = eco.checked?'每秒最多识别一次，预览也降频。':'每秒最多识别两次。'
  el('rule').textContent = auto.checked ?
    frequency+scope+'内连续'+count+'次有人'+wait+'时抓拍，连续空场 5 秒后可再次触发。'+
    (eco.checked || strict.checked || wait?'短暂经过可能漏报。':'') :
    '仅手动抓拍，不自动识别或预警。'
}
behavior.onchange = tracking.onchange = rate.onchange = auto.onchange = eco.onchange = strict.onchange = describe
describe()
preview.onchange = ()=>{network.textContent = preview.checked?'相机开启后将上传预览帧':'关闭时只上传抓拍图片'}
snap.onclick = ()=>{
  if (!current || !valid(current)) return
  if (!freshFrame(current)) return tell('等待新画面，请稍后再拍。',true)
  capture(current,frame(1280))
}
document.addEventListener('visibilitychange',()=>{
  if (!current) return
  current.revision++
  timing.textContent = ''
  interrupt(current)
  overlay.width = 0
  if (document.hidden) state.textContent = '后台暂停'
  else {
    current.waitingSince=current.readyAt=Date.now()
    state.textContent = !auto.checked?'手动模式':current.failed?'自动识别不可用':'等待新画面'
    video.play().catch(()=>tell('请停止后重新启动相机。',true))
  }
})
window.addEventListener('pagehide',stop)

start.disabled=true
initialize().catch(()=>{
  report('待传队列不可用，请检查登录、网络和浏览器存储权限，然后刷新。',0)
  tell('尚未开启采集，未确认本机可保存照片。',true)
})
