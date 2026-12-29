import {settings,actors,prepare,analyze,addWindow,project,restore,csv,step,dwell} from './lab.mjs'

const $=id=>document.getElementById(id)
const names=['空场','区外路过','区内短停','持续停留','离场重入']
const methods={A:'单帧',B:'区域',C:'连续停留',D:'去重与复位'}
const stamp=t=>(t*step/1000).toFixed(1)+' s'
const pct=n=>n===null?'—':(100*n).toFixed(2)+'%'
const element=(tag,text)=>{
  const node=document.createElement(tag)
  if(text!==undefined)node.textContent=text
  return node
}
const blind=location.hash==='#annotate'
let labels={},mode=blind?'edit':'ref',batch='dev',delay=dwell,index=blind?3:30,tick=blind?0:10
let dataset=prepare(batch,delay),run,order=[],pending=null,timer=null,dirty=false
const current=()=>dataset.clips[index]
const intervals=()=>mode==='ref'?current().windows:labels[current().id]
const activeRow=()=>run?.rows.find(r=>r.id===current().id)
const notify=text=>{$('message').textContent=text}
const isEditing=()=>mode==='edit'
const method=()=>$('method').value
const failed=s=>s.miss+s.duplicates+s.outside>0

function pause(){
  clearInterval(timer)
  timer=null
  $('play').textContent='播放'
}
function seek(t,stop=true){
  if(stop)pause()
  tick=Math.max(0,Math.min(t,39))
  $('clock').textContent=stamp(tick)
  $('counter').textContent='帧 '+tick+' / 39'
  $('seek').value=tick
  $('pointer').style.left=((tick+.5)*2.5)+'%'
  const person=actors(current().id,tick)[0]
  const box=current().frames[tick][0]
  for(const [id,b] of [['person',person],['detector',isEditing()?null:box]]){
    $(id).style.display=b?'':'none'
    if(b)$(id).setAttribute('transform','translate('+(b.x+b.w/2)+' '+(b.y+b.h-130)+')')
  }
  const alerts=isEditing()?[]:Object.keys(methods).filter(m=>current().alarms[m].includes(tick))
  $('caption').textContent=isEditing()?'独立标注 · 已隐藏检测与预警':
    (box?'检测到 1 个框':'未检测到目标')+'   /   '+(alerts.length?'预警 '+alerts.join(' · '):'本帧无预警')
}
function toggle(){
  if(timer)return pause()
  if(tick===39)seek(0)
  $('play').textContent='暂停'
  timer=setInterval(()=>{
    seek(tick+1,false)
    if(tick===39)pause()
  },step)
}
function track(name){
  const node=element('div')
  node.className='track'
  node.dataset.name=name
  node.onclick=e=>seek(Math.floor(40*(e.clientX-node.getBoundingClientRect().left)/node.clientWidth))
  $('lanes').append(node)
  return node
}
function drawTracks(){
  $('lanes').replaceChildren()
  const truth=track('应报')
  const windows=intervals()
  for(const [a,b] of windows??[]){
    const span=element('i')
    span.style.left=(a*2.5)+'%'
    span.style.width=((b-a+1)*2.5)+'%'
    truth.append(span)
  }
  if(isEditing())return
  for(const [key,alarms] of Object.entries(current().alarms)){
    const lane=track(key)
    const seen=new Set()
    for(const t of alarms){
      const n=windows?.findIndex(([a,b])=>t>=a&&t<=b)
      const status=n===undefined?'未评分':n===-1?'区间外':seen.has(n)?'重复':'匹配'
      seen.add(n)
      const dot=element('i')
      dot.className='dot'+(status==='未评分'?' neutral':status==='匹配'?'':' bad')
      dot.style.left=((t+.5)*2.5)+'%'
      dot.title=key+' · '+stamp(t)+' · '+status
      lane.append(dot)
    }
  }
}

function drawTable(){
  $('results').hidden=isEditing()
  $('table').replaceChildren()
  if(isEditing())return
  $('scope').textContent=(mode==='ref'?'参考标签':'人工标签')+' · '+run.rows.length+' / 50 段'
  $('download').disabled=!run.rows.length
  for(const [m,s] of Object.entries(run.summary)){
    const tr=element('tr')
    if(m===method())tr.className='selected'
    const wait=s.waitMs.map(x=>x===null?'—':(x/1000).toFixed(1)+' s').join(' / ')
    for(const v of [m+' · '+methods[m],s.expected,s.total,s.match,s.duplicates,s.outside,s.miss,
      pct(s.precision),pct(s.recall),wait])tr.append(element('td',v))
    $('table').append(tr)
  }
}
function drawLabels(){
  const target=$('labels')
  target.replaceChildren()
  const windows=intervals()
  if(!windows?.length)target.append(element('p',windows?'确认无事件':'本段未标注，不计入人工统计'))
  for(const [i,[a,b]] of (windows??[]).entries()){
    const wrap=element('div')
    wrap.className='interval row'
    const start=element('button',stamp(a)),end=element('button',stamp(b))
    start.onclick=()=>seek(a)
    end.onclick=()=>seek(b)
    wrap.append('应报 '+(i+1),start,'–',end)
    if(isEditing()){
      const del=element('button','删除')
      del.className='right'
      del.disabled=pending!==null
      del.onclick=()=>saveLabel(windows.length===1?undefined:windows.filter((_,j)=>i!==j))
      wrap.append(del)
    }
    target.append(wrap)
  }
}
function drawInspector(){
  const edit=isEditing()
  $('identity').textContent=edit?'CLIP '+String(order.indexOf(index)+1).padStart(2,'0')+' / 50':current().id
  $('title').textContent=edit?'标注应报区间':names[Math.floor(index/10)]
  $('hint').textContent=edit?'按固定 3 秒标准判断。标出每次满足条件的停留，从入区首帧到离区前最后一帧。重入另标一段。':
    '青色横条为应报区间，蓝点为首报，橙点为重复或区间外预警。点击时间轴可定位。'
  $('editor').hidden=!edit
  $('inspection').hidden=edit
  $('pending').textContent=pending===null?'按 I 标起点，按 O 标终点。':'待完成 · 起点 '+stamp(pending)+'（帧 '+pending+'）'
  $('begin').disabled=pending!==null
  $('end').disabled=$('cancel').disabled=pending===null
  $('negative').disabled=pending!==null||intervals()!==undefined
  $('clear').disabled=pending!==null||intervals()===undefined
  drawLabels()
  const n=dataset.clips.filter(c=>Object.hasOwn(labels,c.id)).length
  $('progress').textContent='本批人工标注 '+n+' / 50'
  $('todo').hidden=!edit
  $('todo').disabled=n===50
  $('memo').textContent=(dirty?'有未保存的更改。':'')+'退出前请保存项目。'+
    (edit?'标注时隐藏检测结果。':batch==='eval'?'测试集停留参数已锁定。':'在调参集设置停留时长，测试集沿用此值。')
  if(edit)return
  const row=activeRow(),m=method()
  const count=run.rows.filter(r=>failed(r.stats[m])).length
  $('exception').textContent='下一异常段 · '+count
  $('exception').disabled=!count
  if(!row){
    $('detail').textContent='本段没有人工标签。请返回独立标注，或选择已完成的样本。'
    return
  }
  const s=row.stats[m]
  const extra=[]
  for(const [a,b] of row.windows)if(!row.alarms[m].some(t=>a<=t&&t<=b))extra.push('漏报 '+stamp(a)+' 至 '+stamp(b))
  $('detail').textContent=m+' 本段匹配 '+s.match+' / '+s.expected+'，重复 '+s.duplicates+'，区间外 '+s.outside+'，漏报 '+s.miss+'。'+extra.join('。')
  const clues=[]
  current().frames.forEach((boxes,t)=>{
    if(actors(row.id,t).length!==boxes.length)clues.push(t)
  })
  if(clues.length)$('detail').append(element('p','画面与检测不一致 · '+clues.map(stamp).join('、')))
  const dots=element('div')
  dots.className='row'
  for(const t of row.alarms[m]){
    const point=element('button',stamp(t))
    point.onclick=()=>seek(t)
    dots.append(point)
  }
  if(dots.childElementCount)$('detail').append(element('p',m+' 预警时刻'),dots)
}

function redraw(){
  // Permute presentation order in annotation mode without exposing scene names or outcomes.
  order=dataset.clips.map((_,i)=>isEditing()?(17*i+3)%50:i)
  $('clip').replaceChildren(...order.map((j,k)=>{
    const c=dataset.clips[j]
    const text=isEditing()?'样本 '+String(k+1).padStart(2,'0'):names[Math.floor(j/10)]+' · '+c.id
    return new Option(text+(mode!=='ref'&&Object.hasOwn(labels,c.id)?' ✓':''),j)
  }))
  $('clip').value=index
  $('batch').value=batch
  $('dwell').value=delay
  $('dwell').disabled=batch==='eval'||isEditing()
  for(const key of ['ref','edit','review'])$(key).setAttribute('aria-pressed',mode===key)
  run=isEditing()?null:analyze(dataset,mode==='ref'?null:labels)
  drawInspector()
  drawTracks()
  drawTable()
  seek(tick)
}
function ready(){
  pause()
  if(pending!==null){
    notify('请先标终点或取消当前起点。')
    return false
  }
  notify('')
  return true
}
function choose(i,t=0){
  if(!ready()){$('clip').value=index;return}
  index=i
  tick=t
  redraw()
}
function jump(predicate){
  const i=order.indexOf(index)
  const next=[...order.slice(i+1),...order.slice(0,i+1)].find(j=>predicate(dataset.clips[j]))
  if(next===undefined)return
  const row=run?.rows.find(r=>r.id===dataset.clips[next].id)
  let frame=0
  if(row){
    const alarms=row.alarms[method()]
    const missed=row.windows.find(([a,b])=>!alarms.some(t=>t>=a&&t<=b))
    const seen=new Set()
    const wrong=alarms.find(t=>{
      const n=row.windows.findIndex(([a,b])=>a<=t&&t<=b)
      if(n===-1||seen.has(n))return true
      seen.add(n)
      return false
    })
    frame=missed?.[0]??wrong??0
  }
  choose(next,frame)
}
function saveLabel(windows){
  pending=null
  if(windows===undefined)delete labels[current().id]
  else labels[current().id]=windows
  dirty=true
  notify('')
  redraw()
}

$('play').onclick=toggle
$('back').onclick=()=>seek(tick-1)
$('forward').onclick=()=>seek(tick+1)
$('seek').oninput=e=>seek(Number(e.target.value))
$('prev').onclick=()=>choose(order[(order.indexOf(index)+49)%50])
$('next').onclick=()=>choose(order[(order.indexOf(index)+1)%50])
$('clip').onchange=e=>choose(Number(e.target.value))
$('todo').onclick=()=>jump(c=>!Object.hasOwn(labels,c.id))
$('method').onchange=()=>{drawInspector();drawTable()}
$('exception').onclick=()=>jump(c=>run.rows.some(r=>r.id===c.id&&failed(r.stats[method()])))
for(const key of ['ref','edit','review'])$(key).onclick=()=>{
  if(!ready())return
  if(key==='edit'&&mode==='ref'){
    // Start with a different, unlabelled sample when leaving the answer key.
    const first=dataset.clips.map((_,i)=>(17*i+3)%50)
      .find(j=>j!==index&&!Object.hasOwn(labels,dataset.clips[j].id))
    index=first??index
  }
  mode=key
  if(isEditing())tick=0
  redraw()
}
$('batch').onchange=e=>{
  if(!ready()){e.target.value=batch;return}
  batch=e.target.value
  dataset=prepare(batch,delay)
  tick=0
  redraw()
}
$('dwell').onchange=e=>{
  if(batch!=='dev'||isEditing())return
  delay=Number(e.target.value)
  dataset=prepare(batch,delay)
  dirty=true
  redraw()
}
$('begin').onclick=()=>{
  pause()
  pending=tick
  notify('')
  drawInspector()
}
$('end').onclick=()=>{
  pause()
  try{saveLabel(addWindow(intervals()??[],pending,tick))}
  catch(e){notify(e.message)}
}
$('cancel').onclick=()=>{pending=null;notify('');drawInspector()}
$('negative').onclick=()=>saveLabel([])
$('clear').onclick=()=>{if(confirm('撤销本段的全部标注？'))saveLabel(undefined)}
document.addEventListener('keydown',e=>{
  if(e.altKey||e.ctrlKey||e.metaKey||e.target.matches('select'))return
  if(e.target.matches('input')&&e.key.startsWith('Arrow'))return
  if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
    e.preventDefault()
    seek(tick+(e.key==='ArrowLeft'?-1:1))
  }else if(e.key===' '&&!e.target.matches('button')){
    e.preventDefault()
    toggle()
  }else if(isEditing()&&!e.repeat){
    if(e.key.toLowerCase()==='i')$('begin').click()
    if(e.key.toLowerCase()==='o')$('end').click()
  }
})
function download(name,text,type){
  const link=element('a')
  link.href=URL.createObjectURL(new Blob([text],{type}))
  link.download='hawkeye-'+name
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),5000)
}
$('download').onclick=()=>download(batch+'-'+run.source+'-'+delay+'ms.csv',csv(run),'text/csv')
$('save').onclick=()=>{
  if(!ready())return
  download('labels.json',JSON.stringify(project(labels,delay)),'application/json')
  dirty=false
  drawInspector()
  notify('已请求下载两批标注与停留参数，请确认文件保存成功。')
}
$('import').onclick=()=>{if(ready())$('file').click()}
$('file').onchange=async e=>{
  const file=e.target.files[0]
  e.target.value=''
  if(!file)return
  try{
    if(file.size>128*1024)throw Error('项目文件超过 128 KiB')
    const data=restore(await file.text())
    if(!ready()||((dirty||Object.keys(labels).length)&&!confirm('导入将替换两批现有标注和参数。继续？')))return
    labels=data.labels
    delay=data.dwellMs
    dataset=prepare(batch,delay)
    dirty=false
    mode='edit'
    tick=0
    redraw()
    notify('已导入 '+Object.keys(labels).length+' 段标注。')
  }catch(err){notify(err instanceof SyntaxError?'无法读取 JSON 文件。':err.message)}
}
window.addEventListener('beforeunload',e=>{
  if(dirty||pending!==null){e.preventDefault();e.returnValue=true}
})
$('dwell').replaceChildren(...settings.choices.map(ms=>new Option(ms/1000+' 秒',ms)))
redraw()
