import {riskLabel,ruleSummary} from './incident.mjs'
import {captureTime} from './health.mjs'
import {shell,signOut} from './shell.mjs'
import {removeCapture} from './remove.mjs'
const dev=document.body.dataset.mode==='dev'
const env=dev?'本机开发':'试运行'
const byId=id=>document.getElementById(id)
const icons={
  lens:'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5 M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  refresh:'M20 10a8 8 0 1 0-1 7 M20 4v6h-6',
  camera:'M4 6h11v12H4zM15 10l6-3v10l-6-3',
  log:'M4 5h16v14H4zM4 10h16m-11 0v9',
  clear:'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2'
}
const icon=k=>'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+icons[k]+'"/></svg>'
document.body.innerHTML=`
<main id="desk">
<div class="row"><div><h1>值守总览</h1><p class="hint">${dev?'本机开发 · 仅使用测试数据，外发与自动清理已关闭':'自动识别人员，按布防时段预警。值守时请保持页面在前台。'}</p></div>
<div class="tags"><button id="refresh">${icon('refresh')} 刷新</button><button id="logout" hidden>退出登录</button><button class="main" id="startWatch" hidden>${icon('lens')} 自动值守</button></div></div>
<div id="watch" hidden><div class="row"><label>本机设备 <input id="device" value="WEB-01" maxlength="40" size="12"></label><span id="watchStatus">相机未启动</span><button id="stopWatch">关闭值守区</button></div></div>
<div id="notice" role="status"></div><div id="overview" aria-live="polite">正在加载全库统计…</div>
<div class="rail"><h2>抓拍记录</h2><div class="tools"><button id="all" aria-pressed="true">全部抓拍</button><button id="alerts" aria-pressed="false">待处理预警</button><button id="closed" aria-pressed="false">已关闭</button><input id="search" placeholder="文件名、分析、标签" type="search" aria-label="搜索抓拍"></div></div>
<output id="status" aria-live="polite"></output><section id="events"></section><div role="status" id="feedback"></div></main>`
shell(dev)
let role
const logout=byId('logout')
logout.onclick=signOut
async function loadRole(){
 const session=await (await api('/api/session')).json()
 role=session.role
 if(!['admin','operator','viewer'].includes(role))throw Error('无法核对账号权限')
 for(const id of ['nav-home','nav-dash','nav-me','startWatch']){
  if(byId(id))byId(id).hidden=role!=='admin'
 }
 logout.hidden=dev||role==='admin'
 if(role!=='admin'){
  document.querySelector('#desk .hint').textContent=(role==='viewer'?'只读，显示脱敏记录':'值守，可查看原图和确认关闭')+' · 仅显示授权设备'
  byId('search').hidden=role==='viewer'
 }
 if(role==='viewer')byId('live').textContent='只读模式，请按需刷新'
}
const list=byId('events'), status=byId('status'), live=byId('live')
let revision=0,filter='all',stream,timer,searchTimer,frame,fit
const node=(tag,value,cls='')=>{
  const n=document.createElement(tag)
  n.className=cls
  n.textContent=value
  return n
}
function tell(message){
 clearTimeout(timer)
 byId('feedback').textContent=message
 timer=setTimeout(()=>byId('feedback').textContent='',5500)
}
async function api(path,body){
 const token=document.cookie.split('; ').find(c=>c.startsWith('csrf='))?.slice(5)
 const r=await fetch(path,body?{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':token||''},body:JSON.stringify(body)}:{cache:'no-store'})
 if(r.redirected||r.status===401)throw Error(dev?'请先进入开发环境':'登录已过期，请重新登录')
 if(path==='/api/events/update'&&r.status===409){refresh();throw Error('处置已更新，请重新核对')}
 if(!r.ok)throw Error('请求失败 · '+r.status)
 return r
}
function listen(){
 if(stream||role==='viewer')return
 stream=new EventSource('/api/events/subscribe')
 stream.onopen=()=>{live.textContent='预警已连接';live.className='online';refresh()}
 stream.onerror=()=>{live.textContent=stream.readyState===2?'连接已关闭，请重新登录':'预警重连中';live.className=''}
 stream.onmessage=({data})=>{
  const msg=JSON.parse(data)
  if(msg.type!=='ALERT')return
  byId('notice').textContent='新预警 #'+msg.event_id+' · '+msg.device_id+' · '+msg.content+' · '+msg.time
  refresh()
 }
}
function card(e){
 const wrap=node('article',''),link=node('a','','photo'),img=node('img','')
 const closed=e.Status==='closed',d=e.Rule
 wrap.dataset.event=e.ID
 if(role!=='viewer'&&e.Filename)link.href=img.src='/uploads/'+encodeURIComponent(e.Filename)
 link.target='_blank';link.rel='noopener'
 img.alt='查看原图 #'+e.ID;img.loading='lazy'
 link.append(img,node('span',closed?'已关闭':e.Status==='reviewing'?'复核中':d?.status==='review'?'待复核':riskLabel(d),closed?'closed':d?.status))
 const content=node('div','','content'),row=node('div','','row')
 row.append(node('strong',e.DeviceID),node('small','#'+e.ID+' · '+e.CaptureTime))
 const source=({manual:'手动',detector:'自动识别',legacy:'历史',replay:'回放'})[d?.source]||''
 let details=[source,ruleSummary(d),captureTime(d)].filter(Boolean).join(' · ')
 if(e.Tags)try{const m=JSON.parse(e.Tags);if(m.ms!=null)details+=' · '+m.ms+' ms · '+(m.boxes||[]).length+' 个框'}catch{}
 const why=node('p',(e.Status==='reviewing'?riskLabel(d)+' · ':'')+(d?.reason||'历史抓拍 · 无规则记录'))
 const ai=(d?.simulation?'模拟 '+d.simulation+' · ':'')+(e.AIAnalysis||(e.AnalysisStatus==='failed'?(e.AnalysisError==='auth'?'凭证或权限异常':'分析不可用')+'，请人工复核':e.AnalysisStatus==='skipped'?'未调用云端 AI':'分析进度见时间线'))
 const foot=node('footer',''),ack=node('button',closed?'已关闭':'确认关闭'),history=node('button','复核与时间线'),remove=node('button','删除','danger')
 history.dataset.history=e.ID;ack.disabled=closed
 remove.insertAdjacentHTML('afterbegin',icon('clear'))
 ack.onclick=async()=>{
  ack.disabled=true
  try{
   const r=await api('/api/events/update',{filename:e.Filename,status:'closed',expected_status:e.Status,expected_revision:e.QuickRevision})
   if((await r.json()).status!=='ok')throw Error('未确认关闭，请刷新核对')
   tell('已关闭 #'+e.ID+'，原图已保留');refresh()
  }catch(err){tell(err.message);ack.disabled=false}
 }
 remove.onclick=async()=>{
  remove.disabled=true
  try{
   if(await removeCapture(e,env)){
    wrap.remove();byId('notice').textContent='';tell('已删除抓拍 #'+e.ID);refresh()
   }
  }catch(err){tell(err.name==='TypeError'?'未确认删除，请刷新并检查连接':err.message)}
  finally{remove.disabled=false}
 }
 if(role!=='viewer'){
  foot.append(history)
  if(e.QuickRevision||closed)foot.append(ack)
 }
 if(role==='admin')foot.append(remove)
 content.append(row,why,node('small',details),node('div',ai,'desc'),foot)
 if(role!=='viewer')wrap.append(link)
 wrap.append(content)
 return wrap
}
async function refresh(){
 const rev=++revision,q=new URLSearchParams()
 if(filter==='alerts')q.set('alerts','open')
 if(filter==='closed')q.set('status','closed')
 if(byId('search').value.trim())q.set('q',byId('search').value.trim())
 try{
  if(!role)await loadRole()
  const {events}=await (await api('/api/events?'+q)).json()
  if(rev!==revision)return
  listen()
  if(dev)byId('login').hidden=true
  const records=events||[]
  list.replaceChildren(...records.map(card))
  status.textContent='当前显示 '+records.length+' 条 · 按最新接收排序，最多 100 条'
  if(!records.length){
   const empty=node('div','','empty')
   empty.innerHTML=icon(filter==='alerts'?'clock':'log')
   empty.append(node('p',q.has('q')?'没有匹配的抓拍':filter==='alerts'?'暂无待处理预警':filter==='closed'?'暂无已关闭记录':role!=='admin'?'暂无抓拍':dev?'暂无抓拍，运行 02 回放或打开自动值守':'暂无抓拍，打开自动值守开始采集'))
   list.append(empty)
  }
  document.dispatchEvent(new Event('hawkeye:refresh'))
 }catch(e){
  if(rev!==revision)return
  list.replaceChildren();status.textContent=e.message
  role=null
  if(dev)byId('login').hidden=false
 }
}
for(const id of ['all','alerts','closed'])byId(id).onclick=()=>{
 filter=id
 for(const btn of ['all','alerts','closed'])byId(btn).setAttribute('aria-pressed',String(btn===id))
 refresh()
}
byId('search').oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(refresh,300)}
byId('refresh').onclick=refresh
if(dev)byId('login').onclick=async()=>{
 try{await api('/login',window.localLogin);refresh()}catch(e){tell(e.message)}
}
const watch=byId('watch'),device=byId('device')
function mount(){
 const id=device.value.trim()
 if(!/^[A-Za-z0-9_-]{1,40}$/.test(id)||/^(MOB|FEED)-/i.test(id))return tell('请使用独立设备编号，如 WEB-01')
 if(frame?.contentDocument?.getElementById('start')?.textContent==='停止'){
  device.value=frame.dataset.id;return tell('请先停止值守再更换设备')
 }
 fit?.disconnect()
 frame?.remove()
 frame=document.createElement('iframe')
 frame.dataset.id=id;frame.title='自动值守';frame.allow='camera'
 frame.src='/camera?id='+encodeURIComponent(id)
 frame.onload=()=>{
  if(!frame?.isConnected)return
  const doc=frame.contentDocument, state=doc?.getElementById('state')
  if(!state){byId('watchStatus').textContent='请先登录';return}
  const sheet=doc.querySelector('main')
  doc.querySelector('header').hidden=true
  fit=new ResizeObserver(()=>{
   if(frame?.contentDocument===doc)frame.style.height=Math.ceil(sheet.getBoundingClientRect().height)+2+'px'
  })
  fit.observe(sheet)
  const update=()=>{byId('watchStatus').textContent=state.textContent}
  new MutationObserver(update).observe(state,{childList:true,subtree:true})
  update()
  const count=doc.getElementById('notice')
  if(count)new MutationObserver(()=>{if(count.textContent.startsWith('最近记录'))refresh()}).observe(count,{childList:true,subtree:true})
 }
 watch.append(frame)
}
device.onchange=mount
byId('startWatch').onclick=()=>{
 if(dev&&!byId('login').hidden)return tell('请先进入开发环境')
 watch.hidden=false
 if(!frame)mount()
 watch.scrollIntoView({block:'start'})
}
byId('stopWatch').onclick=()=>{
 fit?.disconnect();frame?.remove();frame=null;watch.hidden=true;refresh()
}
window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()})
document.addEventListener('hawkeye:reviewed',refresh)
await import('./history.mjs')
refresh()
