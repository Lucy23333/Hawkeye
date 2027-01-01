import {checkProject,checkVisits,newProject,visit} from './annotations.mjs'
import {parseManifest} from './materials.mjs'

const $=id=>document.getElementById(id)
const {index,timesMs}=JSON.parse($('timing').textContent)
const deadline=Date.parse(index.nextDeleteAt)
const video=document.createElement('video')
video.muted=true
const canvas=$('frame'),ctx=canvas.getContext('2d')
let project=newProject(index),part=0,frame=0,pending=null
let url,ready=false,seeking=false,playing=false,expired=false,dirty=false,busy=false,timer,expiry
const clip=()=>index.clips[part]
const visits=()=>project.labels[part].visits
const last=()=>clip().firstFrame+clip().frameCount-1
const ms=t=>t+' ms'
const at=i=>Math.max(clip().startMs,Math.min(clip().endMs-1,Math.round(timesMs[i])))
const message=s=>$('message').textContent=s
const disable=(id,value)=>$(id).disabled=value
function pause(){
  clearTimeout(timer)
  playing=false
  $('play').textContent='播放'
}
function release(){
  pause()
  ready=false
  video.onseeked=video.onerror=video.onloadedmetadata=null
  video.removeAttribute('src')
  video.load()
  if(url)URL.revokeObjectURL(url)
  url=null
  ctx.clearRect(0,0,canvas.width,canvas.height)
  canvas.hidden=true
}

function active(){
  if(expired)return false
  if(Date.now()<deadline)return true
  expired=true
  release()
  dirty=false
  project=null
  document.querySelector('main').textContent='已到清理时间，请关闭页面并按约定清理文件。'
  for(const b of document.querySelectorAll('button,input'))b.disabled=true
  return false
}
function watch(){
  if(active())expiry=setTimeout(watch,Math.min(2147483647,Math.max(1,deadline-Date.now())))
}
window.addEventListener('pagehide',()=>{
  clearTimeout(expiry)
  release()
})
window.addEventListener('pageshow',event=>{if(event.persisted)location.reload()})
window.addEventListener('beforeunload',event=>{
  if(dirty||pending!==null){event.preventDefault();event.returnValue=true}
})
document.addEventListener('visibilitychange',()=>{if(active()&&document.hidden)pause()})

function controls(){
  const locked=!ready||busy,marking=pending!==null
  const incomplete=project.labels.some(l=>l.visits===null)
  disable('clip',locked||marking)
  disable('prev',locked||marking||part===0)
  disable('next',locked||marking||part===index.clips.length-1)
  disable('todo',locked||marking||!incomplete)
  disable('play',locked||clip().frameCount<2)
  disable('seek',locked)
  disable('back',locked||frame<=clip().firstFrame)
  disable('forward',locked||frame>=last())
  disable('begin',locked||seeking||marking)
  disable('end',locked||seeking||!marking||at(frame)<=pending)
  disable('toEdge',locked||!marking)
  disable('cancel',locked||!marking)
  disable('negative',locked||marking||visits()!==null)
  disable('clear',locked||marking||visits()===null)
  for(const id of ['restore','save','finish'])disable(id,locked||marking||(id==='finish'&&incomplete))
}

function render(){
  const remaining=project.labels.filter(l=>l.visits===null).length
  $('progress').textContent='已标 '+(index.clips.length-remaining)+' / '+index.clips.length
  $('clip').replaceChildren(...project.labels.map((l,i)=>new Option('片段 '+(i+1)+(l.visits===null?'':'  ✓'),i)))
  $('clip').value=part
  $('identity').textContent='片段 '+(part+1)+'  ·  '+ms(clip().startMs)+' – '+ms(clip().endMs)
  $('title').textContent=!ready?'核对原片后开始标注':visits()===null?'等待标注':!visits().length?'已确认无人入区':
    '入区 '+visits().length+' 次 · 应报 '+visits().filter(x=>x.shouldAlert).length+' 次'
  $('pending').textContent=pending===null?'':'已标入区 '+ms(pending)+'，请定位离区首帧。'
  $('labels').replaceChildren()
  $('lane').replaceChildren()
  const duration=clip().endMs-clip().startMs
  for(const [i,v] of (visits()??[]).entries()){
    const row=document.createElement('div'),jump=document.createElement('button'),del=document.createElement('button')
    row.className='interval row'
    jump.textContent=v.enterMs+' – '+ms(v.exitMs)
    jump.onclick=()=>{pause();seek(timeFrame(v.enterMs))}
    del.className='right'
    del.textContent='删除'
    del.disabled=pending!==null||busy||!ready
    del.onclick=()=>{
      const rest=visits().filter((_,k)=>i!==k)
      change(rest.length?rest:null)
    }
    row.append(jump,v.shouldAlert?'应报':'短停',del)
    $('labels').append(row)
    const bar=document.createElement('i')
    bar.style.left=(v.enterMs-clip().startMs)/duration*100+'%'
    bar.style.width=(v.exitMs-v.enterMs)/duration*100+'%'
    if(!v.shouldAlert)bar.className='neutral'
    $('lane').append(bar)
  }
  controls()
}

function timeFrame(t){
  let low=clip().firstFrame,high=last()
  while(low<high){
    const mid=Math.ceil((low+high)/2)
    if(at(mid)<=t)low=mid
    else high=mid-1
  }
  return low
}

// Seek inside the frame, never to the adjacent frame's exact boundary.
// Only the canvas is visible, so the player cannot run into another clip.
function seek(n){
  if(!active()||!ready||busy)return
  clearTimeout(timer)
  frame=Math.max(clip().firstFrame,Math.min(last(),n))
  seeking=true
  controls()
  const start=timesMs[frame],end=Math.min(timesMs[frame+1]??index.durationMs,clip().endMs)
  video.currentTime=(start+end)/2000
}

function show(){
  if(!active()||!ready||video.seeking)return
  ctx.drawImage(video,0,0,canvas.width,canvas.height)
  canvas.hidden=false
  seeking=false
  $('clock').textContent=ms(at(frame))
  $('counter').textContent=(frame-clip().firstFrame+1)+' / '+clip().frameCount+' 帧'
  $('seek').value=at(frame)
  $('pointer').style.left=100*(at(frame)-clip().startMs)/(clip().endMs-clip().startMs)+'%'
  controls()
  if(playing){
    if(frame===last())pause()
    else timer=setTimeout(()=>seek(frame+1),timesMs[frame+1]-timesMs[frame])
  }
}

function select(i){
  if(!active()||pending!==null||busy)return
  pause()
  part=i
  canvas.hidden=true
  frame=clip().firstFrame
  $('seek').min=clip().startMs
  $('seek').max=clip().endMs-1
  $('left').textContent=ms(clip().startMs)
  $('right').textContent=ms(clip().endMs)
  message('')
  render()
  seek(frame)
}

function change(value){
  if(!active()||!ready||busy)return
  pause()
  try{
    if(value!==null)checkVisits(clip(),value)
    project.labels[part].visits=value
    pending=null
    dirty=true
    message('')
    render()
  }catch{message('时间范围无效或与已有区间重叠，请重新定位。')}
}
function end(t){
  const list=[...(visits()??[]),visit(pending,t)].sort((a,b)=>a.enterMs-b.enterMs)
  change(list)
}

function failed(text){
  if(!active())return
  release()
  busy=false
  $('pick').disabled=false
  $('open').hidden=false
  $('status').textContent='等待原片'
  render()
  message(text)
}
$('pick').onclick=()=>$('file').click()
$('file').onchange=async event=>{
  const file=event.target.files[0]
  event.target.value=''
  if(!file||!active()||busy)return
  if(file.size>256*1024*1024)return message('网页支持最大 256 MiB 的原片，较大文件请用命令行。')
  $('status').textContent='核对原片中'
  $('pick').disabled=true
  busy=true
  try{
    const bytes=await file.arrayBuffer()
    const hash=await crypto.subtle.digest('SHA-256',bytes)
    if(!active())return
    if(Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')!==index.sha256)
      return failed('原片摘要不匹配，请重新选择。')
    video.onerror=()=>failed('浏览器无法解码该原片。')
    video.onloadedmetadata=()=>{
      if(!active())return
      if(!Number.isFinite(video.duration)||Math.abs(video.duration*1000-index.durationMs)>1)
        return failed('浏览器读取的原片时长不符。')
      canvas.width=video.videoWidth
      canvas.height=video.videoHeight
      $('open').hidden=true
      $('status').textContent='原片已核对'
      video.onseeked=show
      busy=false
      ready=true
      select(part)
    }
    url=URL.createObjectURL(new Blob([bytes],{type:'video/mp4'}))
    video.src=url
  }catch{failed('无法读取原片，请使用本机 Chrome。')}
}

$('play').onclick=()=>{
  if(playing)return pause()
  playing=true
  $('play').textContent='暂停'
  seek(frame===last()?clip().firstFrame:frame)
}
$('back').onclick=()=>{pause();seek(frame-1)}
$('forward').onclick=()=>{pause();seek(frame+1)}
$('seek').oninput=e=>{pause();seek(timeFrame(Number(e.target.value)))}
$('clip').onchange=e=>select(Number(e.target.value))
$('prev').onclick=()=>select(part-1)
$('next').onclick=()=>select(part+1)
$('todo').onclick=()=>{
  for(let i=1;i<=index.clips.length;i++){
    const j=(part+i)%index.clips.length
    if(project.labels[j].visits===null)return select(j)
  }
}
$('begin').onclick=()=>{pause();pending=at(frame);message('');render()}
$('end').onclick=()=>end(at(frame))
$('toEdge').onclick=()=>end(clip().endMs)
$('cancel').onclick=()=>{pending=null;message('');render()}
$('clear').onclick=()=>{if(confirm('清空当前片段的标注？'))change(null)}
$('negative').onclick=()=>change([])
window.addEventListener('keydown',event=>{
  if(!active()||event.ctrlKey||event.altKey||event.metaKey||event.target.matches('select'))return
  const id={' ':'play',arrowleft:'back',arrowright:'forward',i:'begin',o:'end'}[event.key.toLowerCase()]
  if(!id)return
  event.preventDefault()
  $(id).click()
})

$('restore').onclick=()=>$('project').click()
$('project').onchange=async event=>{
  const file=event.target.files[0]
  event.target.value=''
  if(!file||!active()||busy)return
  pause()
  busy=true
  render()
  try{
    if(file.size>8388608)throw Error()
    const saved=parseManifest(new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer()))
    if(!active())return
    checkProject(saved,index)
    if(dirty&&!confirm('替换尚未保存的标注？'))return
    project=saved
    dirty=false
    busy=false
    select(Math.max(0,project.labels.findIndex(l=>l.visits===null)))
    message('已恢复标注。')
  }catch{message('标注格式、原片或片段边界不匹配，原有记录已保留。')}
  finally{busy=false;if(active())render()}
}
function download(complete){
  if(!active())return
  pause()
  try{
    checkProject(project,index,{complete})
    const data=new Blob([JSON.stringify(project)+'\n'],{type:'application/json'})
    if(data.size>8388608)return message('项目超过 8 MiB。')
    const a=document.createElement('a')
    a.href=URL.createObjectURL(data)
    a.download=complete?'hawkeye-annotations.json':'hawkeye-draft.json'
    a.click()
    setTimeout(()=>URL.revokeObjectURL(a.href),1000)
    dirty=false
    message('已请求下载，请确认文件已保存。')
  }catch{message('请核对原片和未完成的标注。')}
}
$('save').onclick=()=>download(false)
$('finish').onclick=()=>download(true)
$('expiry').textContent='清理期限 '+new Date(deadline).toLocaleString('zh-CN')
render()
watch()
