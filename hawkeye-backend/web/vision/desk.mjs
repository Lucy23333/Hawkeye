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
document.head.insertAdjacentHTML('beforeend',`<style>
*{box-sizing:border-box}body{margin:0;background:#09141d;color:#edf6f6;font:15px/1.55 system-ui,"Microsoft YaHei",sans-serif;color-scheme:dark}
:root{--mint:#7de6c9;--line:#2a424f;--muted:#a4bdc9;--panel:#10212d}
main,.top{width:min(1200px,91%);margin:auto}
header{border-bottom:1px solid var(--line);background:#0c1b25}
.top,.row,nav,.rail,button,a,.pill,.tags,.tools{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.top,.row,.rail{justify-content:space-between}
.top{padding:16px 0}.brand{font:bold 18px system-ui;letter-spacing:2px;display:flex;align-items:center;gap:10px}
svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.brand svg{color:var(--mint);width:31px;height:31px}
.pill{font:500 12px system-ui;letter-spacing:0;color:var(--mint);padding:5px 10px;background:#163934;border-radius:5px}
.dev{background:#453021;color:#ffd087}
main{padding:32px 0 64px}h1,h2,p{margin:0}h1{font-size:clamp(23px,3vw,32px);letter-spacing:1px}h2{font-size:19px}
small,output,.hint{color:var(--muted);font-size:13px}
a,button,select,input{font:500 14px system-ui;color:#dcebf0;border:1px solid #345161;background:#152c39;border-radius:8px;padding:9px 14px;text-decoration:none;min-height:39px}
a,button,select{cursor:pointer}button:disabled{opacity:.62;cursor:default}a:hover,button:enabled:hover{border-color:var(--mint)}
nav a{background:none;border-color:transparent;color:#bcd0d9;padding:7px 9px}
button.main{background:var(--mint);color:#08261f;font-weight:700;padding:12px 20px;border:0}
button.main:hover{background:#99f4dd}button[aria-pressed=true]{color:var(--mint);border-color:#44897e;background:#133733}
#live{font-size:13px;color:#ffbc80}#live:before{content:"";display:inline-block;background:currentColor;border-radius:50%;width:7px;height:7px;margin-right:7px}#live.online{color:var(--mint)}
#desk #overview{margin:24px 0;padding:20px 24px;align-items:center;background:linear-gradient(110deg,#112935,#0e1f2b)}
#desk #overview b{font-size:21px;color:var(--mint)}
#watch{border:1px solid var(--line);border-radius:12px;margin-top:16px;overflow:hidden}
iframe{width:100%;border:0;display:block;height:72vh}
#watch .row{padding:12px 18px;background:#112632}
.rail{margin:24px 0 12px}.tools{gap:7px}#search{width:200px;max-width:100%}
#events{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,335px),1fr));gap:18px;margin-top:14px}
article,.empty{border:1px solid var(--line);background:var(--panel);border-radius:13px;overflow:hidden}
.photo{position:relative;display:block;border:0;border-radius:0;padding:0;background:#050e15}
.photo img{width:100%;display:block;aspect-ratio:16/9;object-fit:contain}
.photo span{position:absolute;top:12px;left:12px;background:#12222ded;border:1px solid #41545e;font-weight:600;border-radius:6px;padding:4px 10px;font-size:12px}
.photo .alert{background:#482815eb;color:#ffc384;border-color:#915d33}
.photo .closed{color:var(--mint)}
.content{padding:16px;overflow-wrap:anywhere}.content p{margin:8px 0 2px}.content strong{font-size:16px}.content .desc{color:#acc4d0;font-size:13px;margin-top:4px;white-space:pre-line}
footer{border-top:1px solid var(--line);margin-top:15px;padding-top:12px;display:flex;align-items:center;gap:7px;flex-wrap:wrap}
footer button{font-size:13px;padding:7px 10px}.danger{margin-left:auto;background:none;border-color:transparent;color:#ffb2a4}
#notice:not(:empty),#feedback:not(:empty){padding:12px 16px;border-radius:8px;margin:12px 0;background:#3a3024;color:#ffd49e;overflow-wrap:anywhere}
#feedback:not(:empty){position:fixed;bottom:14px;left:50%;transform:translateX(-50%);background:#204853;color:white;z-index:5;box-shadow:0 4px 20px #0008;width:max-content;max-width:92%}
.empty{grid-column:1/-1;padding:44px 18px;text-align:center;color:var(--muted)}.empty svg{height:36px;width:36px;color:var(--mint);margin-bottom:12px}
[hidden]{display:none!important}
@media(max-width:700px){.top{padding:12px 0}nav{gap:3px}nav a{padding:6px}main{padding-top:20px}#desk #overview{padding:14px}#events{gap:12px}#search{width:100%}.tools{width:100%}.rail{gap:12px}footer button{padding:7px 8px}}
</style>`)
document.body.innerHTML=`
<header><div class="top"><div class="brand">${icon('lens')} HAWKEYE <span class="pill ${dev?'dev':''}">${env} · V1.0</span></div>
<nav><span id="live" role="status">等待连接</span><a href="/manage">${icon('camera')} 设备管理</a>
${dev?'<button id="login">进入开发环境</button>':'<a href="/manage?tab=me">设置</a><a href="/logout">退出</a>'}</nav></div></header>
<main id="desk">
<div class="row"><div><h1>值守工作台</h1><p class="hint">${dev?'本机测试数据 · 回放为模拟检测，外发与自动清理已关闭':'在本机识别人，自动抓拍并按布防时段预警。值守时请保持页面在前台。'}</p></div>
<div class="tags"><button id="refresh">${icon('refresh')} 刷新</button><button class="main" id="startWatch">${icon('lens')} 自动值守</button></div></div>
<div id="watch" hidden><div class="row"><label>本机设备 <input id="device" value="WEB-01" maxlength="40" size="12"></label><span id="watchStatus">相机未启动</span><button id="stopWatch">关闭值守区</button></div></div>
<div id="notice" role="status"></div><div id="overview" aria-live="polite">正在加载全库统计…</div>
<div class="rail"><h2>抓拍记录</h2><div class="tools"><button id="all" aria-pressed="true">全部抓拍</button><button id="alerts" aria-pressed="false">待处理预警</button><button id="closed" aria-pressed="false">已关闭</button><input id="search" placeholder="文件名、分析、标签" type="search" aria-label="搜索抓拍"></div></div>
<output id="status" aria-live="polite"></output><section id="events"></section><div role="status" id="feedback"></div></main>`
const list=byId('events'), status=byId('status'), live=byId('live')
let revision=0,filter='all',stream,timer,searchTimer,frame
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
 if(!r.ok)throw Error('请求失败 · '+r.status)
 return r
}
function listen(){
 if(stream)return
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
 link.href=img.src='/uploads/'+encodeURIComponent(e.Filename)
 link.target='_blank';link.rel='noopener'
 img.alt='查看原图 #'+e.ID;img.loading='lazy'
 link.append(img,node('span',closed?'已关闭':d?.status==='alert'?'人员预警':'待复核',closed?'closed':d?.status))
 const content=node('div','','content'),row=node('div','','row')
 row.append(node('strong',e.DeviceID),node('small','#'+e.ID+' · '+e.CaptureTime))
 const source=({manual:'手动',detector:'自动识别',legacy:'历史',replay:'回放'})[d?.source]||''
 let details=source
 if(e.Tags)try{const m=JSON.parse(e.Tags);if(m.ms!=null)details+=' · '+m.ms+' ms · '+(m.boxes||[]).length+' 个框'}catch{}
 const why=node('p',d?.reason||'历史抓拍 · 无规则记录')
 const ai=(d?.simulation?'模拟 '+d.simulation+' · ':'')+(e.AIAnalysis||(e.AnalysisStatus==='failed'?(e.AnalysisError==='auth'?'凭证或权限异常':'分析不可用')+'，请人工复核':e.AnalysisStatus==='skipped'?'未调用云端 AI':'分析进度见时间线'))
 const foot=node('footer',''),ack=node('button',closed?'已关闭':'确认关闭'),history=node('button','时间线'),remove=node('button','删除','danger')
 history.dataset.history=e.ID;ack.disabled=closed
 remove.insertAdjacentHTML('afterbegin',icon('clear'))
 ack.onclick=async()=>{
  ack.disabled=true
  try{
   const r=await api('/api/events/update',{filename:e.Filename,status:'closed'})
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
 foot.append(history,ack,remove)
 content.append(row,why,node('small',details),node('div',ai,'desc'),foot)
 wrap.append(link,content)
 return wrap
}
async function refresh(){
 const rev=++revision,q=new URLSearchParams()
 if(filter==='alerts')q.set('alerts','open')
 if(filter==='closed')q.set('status','closed')
 if(byId('search').value.trim())q.set('q',byId('search').value.trim())
 try{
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
   empty.append(node('p',q.has('q')?'没有匹配的抓拍':filter==='alerts'?'暂无待处理预警':filter==='closed'?'暂无已关闭记录':dev?'暂无抓拍，运行 02 回放或打开自动值守':'暂无抓拍，打开自动值守开始采集'))
   list.append(empty)
  }
  document.dispatchEvent(new Event('hawkeye:refresh'))
 }catch(e){
  if(rev!==revision)return
  list.replaceChildren();status.textContent=e.message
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
 frame?.remove()
 frame=document.createElement('iframe')
 frame.dataset.id=id;frame.title='自动值守';frame.allow='camera'
 frame.src='/camera?id='+encodeURIComponent(id)
 frame.onload=()=>{
  const doc=frame.contentDocument, state=doc?.getElementById('state')
  if(!state){byId('watchStatus').textContent='请先登录';return}
  const update=()=>{byId('watchStatus').textContent=state.textContent}
  new MutationObserver(update).observe(state,{childList:true,subtree:true})
  update()
  const count=doc.getElementById('detail')
  if(count)new MutationObserver(refresh).observe(count,{childList:true,subtree:true})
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
 frame?.remove();frame=null;watch.hidden=true;refresh()
}
window.addEventListener('pageshow',e=>{if(e.persisted)refresh()})
await import('./history.mjs')
refresh()
