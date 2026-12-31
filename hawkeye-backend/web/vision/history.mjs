import {decisionTimes} from './health.mjs'
import {riskLabel,ruleSummary,sampleGaps} from './incident.mjs'
import {predictionLimitMs} from './tracking.mjs'
// Authenticated workbench and admin dashboard share a single, offline UI.
const el = tag => document.createElement(tag)
const style=el('style')
style.textContent=`
#overview{font:14px/1.6 system-ui,sans-serif;color:#d7e4eb;background:#10202b;border:1px solid #2b424f;border-radius:12px;padding:16px;margin:14px 0;display:grid;grid-template-columns:1fr 1fr;gap:18px}
#overview b{color:#87e6d5;font-size:18px;letter-spacing:0}
#overview small,.he-note{display:block;color:#acc1cc;font-size:13px}
.he-week{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));align-items:end;text-align:center;gap:4px;margin-top:6px;font:12px/1.5 system-ui;font-variant-numeric:tabular-nums}
.he-week i{display:block;width:56%;max-width:28px;margin:3px auto;background:#68cbb9;border-radius:3px 3px 0 0}
.he-link{border:1px solid #395665;border-radius:6px;color:#9ee7d9;padding:5px 10px;margin:5px 5px 5px 0;background:#132635;cursor:pointer;font:13px system-ui}
#he-log{position:fixed;inset:0;margin:auto;box-sizing:border-box;width:min(92vw,480px);max-height:80vh;overflow:auto;padding:22px;border:1px solid #456373;border-radius:16px;background:#11232e;color:#eaf2f5;font:15px/1.6 system-ui}
#he-log::backdrop{background:#03101abf}
#he-log .he-review{margin:12px 0;padding:14px;border-radius:10px;background:var(--subtle,#1b3444);color:var(--ink,#eaf2f5);overflow-wrap:anywhere}
#he-log .he-review details{margin:8px 0;font-size:14px}
#he-log .he-review summary{cursor:pointer;color:var(--accent,#87e6d5)}
#he-log .he-track{margin:10px 0}
#he-log .he-track svg{display:block;width:100%;height:auto;max-height:260px;stroke:none;background:#0b1a24;border:1px solid #456373;border-radius:6px}
#he-log .he-track input{display:block;width:100%;height:30px;margin:2px 0;padding:0;accent-color:var(--accent,#73e6c7)}
#he-log .he-track output{display:block;white-space:pre-line;text-wrap:balance;font-size:13px;font-variant-numeric:tabular-nums;color:var(--ink,#eaf2f5)}
#he-log .he-gap{margin:8px 0;padding:8px 12px;border-left:3px solid currentColor;background:var(--sand,#332b22);color:var(--warm,#ffe2ae);border-radius:4px;font-size:13px}
#he-log .he-review .he-note{color:var(--text-sub,#acc1cc)}
#he-log .he-review a{display:inline-block;text-decoration:none}
#he-log .he-review p{margin:6px 0;color:var(--text-sub,#d4e0ea)}
#he-log .he-review .he-link{padding:9px 12px;margin:8px 5px 0 0}
#he-log .he-review button:disabled{opacity:.55;cursor:default}
#he-log h2{font:600 19px/1.5 system-ui;margin:4px 0 12px}
#he-log ol{padding:0;list-style:none}
#he-log li{border-left:2px solid #72d1bf;padding:4px 14px;margin:12px 0;overflow-wrap:anywhere}
#he-log li.failed{border-color:#ffae83}
@media(max-width:365px){#he-log{padding:14px}#he-log .he-review{padding:10px}}
@media(max-width:760px){#overview{grid-template-columns:minmax(0,1fr);gap:10px}}
`
document.head.append(style)
const text=(tag,value,cls='')=>{
 const n=el(tag)
 n.textContent=value
 n.className=cls
 return n
}
const overview=document.getElementById('overview')
const dialog=el('dialog')
dialog.id='he-log'
dialog.setAttribute('aria-label','事件处置时间线')
document.body.append(dialog)
const names={operator:'值守员',incident:'事件',reviewing:'复核中',record:'普通记录',confirmed:'有效',uncertain:'无法判断',false_positive:'误报',merged:'已合并',escalated:'风险升级',event:'事件',rule:'规则',notice:'通知',analysis:'分析',admin:'管理端',received:'服务器接收',alert:'人员预警',clear:'空场',review:'人工复核',unarmed:'未布防',skipped:'跳过',queued:'排队',processing:'执行中',failed:'失败',done:'完成',interrupted:'上次执行中断',closed:'已关闭',open:'待处理',retry:'手动重试分析',tagged:'更新标签'}
const reasons={attention:'关注',warning:'警告',emergency:'紧急',invalid_rule:'规则或接收时间异常',disabled:'未开启',attempt_limit:'达到尝试上限',network:'网络异常',timeout:'请求超时',rate_limit:'请求受限',upstream:'上游服务异常',auth:'凭证或权限异常',invalid_endpoint:'服务地址异常',not_configured:'配置不完整',invalid_response:'回执无效',request_rejected:'请求被拒',image_unavailable:'证据不可用',destination_changed:'目标已更改',lease_expired:'处理期限已过',model_or_endpoint:'模型或服务地址异常'}
async function get(path){
 const response=await fetch(path,{cache:'no-store'})
 if(!response.ok||response.redirected)throw Error('请检查登录与服务状态')
 return response.json()
}
// Plot only sampled positions. No interpolated frames or inferred identity.
function trackDiagram(track,rules){
 const {samples,width,height}=track
 const block=el('div')
 block.className='he-track'
 const shape=(name,attributes)=>{
  const n=document.createElementNS('http://www.w3.org/2000/svg',name)
  for(const [key,value] of Object.entries(attributes))n.setAttribute(key,value)
  return n
 }
 const h=640*height/width
 const plot=shape('svg',{viewBox:'0 0 640 '+h,role:'img','aria-label':'目标框和已采样的脚点示意图'})
 const box=shape('rect',{fill:'#73e6c726',stroke:'#73e6c7','stroke-width':3})
 const dots=samples.map(({box:[l,,r,b]})=>shape('circle',{cx:(l+r)*320,cy:b*h,r:5}))
 for(const rule of rules){
  const [x,y,u,v]=rule.line||rule.zone
  const attrs={stroke:'#ffd281','stroke-width':2,'stroke-dasharray':'8 5',fill:'none'}
  plot.append(rule.line?shape('line',{...attrs,x1:x*640,y1:y*h,x2:u*640,y2:v*h})
    :shape('rect',{...attrs,x:x*640,y:y*h,width:(u-x)*640,height:(v-y)*h}))
 }
 plot.append(box,...dots)
 const range=el('input'),value=el('output')
 range.type='range'
 range.min=0
 range.max=samples.length-1
 range.value=range.max
 range.setAttribute('aria-label','查看轨迹采样帧')
 const gaps=sampleGaps(samples)
 const jump=text('button','','he-link')
 if(gaps.length){
  block.append(text('div','相邻采样间隔超过 '+predictionLimitMs+' ms，期间没有轨迹记录。请对照前后两帧和抓拍原图，核实目标是否发生切换。','he-gap'))
 }
 function show(){
  const i=range.valueAsNumber,s=samples[i],[l,t,r,b]=s.box
  box.setAttribute('x',l*640)
  box.setAttribute('y',t*h)
  box.setAttribute('width',(r-l)*640)
  box.setAttribute('height',(b-t)*h)
  dots.forEach((dot,j)=>dot.setAttribute('fill',j>i?'none':j===i?'#ffd281':'#73e6c7'))
  value.textContent='帧 #'+s.seq+' · +'+(s.ms-samples[0].ms)+' ms · 检测分数 '+(s.score*100).toFixed(1)+'%'
  if(i>0){
   const gap=gaps.indexOf(i)
   value.textContent+='\n'+(gap<0?'':'长间隔 '+(gap+1)+'/'+gaps.length+' · ')+'与前帧 #'+samples[i-1].seq+' 相隔 '+(s.ms-samples[i-1].ms)+' ms'
  }
  if(gaps.length){
   const next=gaps.find(index=>index>i)??gaps[0]
   jump.textContent=next===i?'对照前帧 #'+samples[i-1].seq:
    '跳到长间隔 '+(gaps.indexOf(next)+1)+'/'+gaps.length+' · #'+samples[next-1].seq+' → #'+samples[next].seq
   jump.onclick=()=>{
    range.value=next===i?i-1:next
    show()
    range.focus()
   }
  }
  range.setAttribute('aria-valuetext',value.textContent)
 }
 range.oninput=show
 show()
 block.append(plot,range,value)
 if(gaps.length)block.append(jump)
 block.append(text('small','拖动或按左右键逐帧查看。绿色框为目标位置，黄点为当前脚点。','he-note'))
 return block
}

function reviewPanel(data,current){
 const panel=el('section')
 panel.className='he-review'
 const rule=data.rule, ids=data.members||[data.id]
 const summary=ruleSummary(rule)
 if(summary)panel.append(text('strong',riskLabel(rule)+' · '+summary))
 if(rule?.rule_version){
  const candidate=rule.observation?.behavior
  if(candidate&&rule.reason)panel.append(text('p',rule.reason))
  const details=el('details')
  details.append(text('summary','查看判定依据'))
  details.append(text('small','版本 '+rule.rule_version,'he-note'))
  const times=decisionTimes(rule)
  if(times)details.append(text('small',times,'he-note'))
  if(candidate){
   details.append(text('div','采集端触发 '+candidate.ids.join('、')))
   if(candidate.version!==rule.rule_version)details.append(text('small','采集时版本 '+candidate.version,'he-note'))
   if(candidate.crowd){
    const frames=candidate.crowd
    details.append(text('div','可见人数采样 '+frames.length+' 帧 · 跨度 '+(frames.at(-1).ms-frames[0].ms)+' ms'))
    if(candidate.frame)details.append(text('div','聚集画幅 '+candidate.frame.join(' × ')))
   }
  }
  const inputs=['布防 '+rule.window,rule.policy?.calibration?'标定 '+rule.policy.calibration:'',rule.observation?.model?'模型 '+rule.observation.model:'']
  details.append(text('div',inputs.filter(Boolean).join(' · ')))
  if(rule.policy?.behavior_frame)details.append(text('div','行为标定画幅 '+rule.policy.behavior_frame.join(' × ')))
  for(const hit of rule.hits||[]){
   const def=rule.policy?.rules?.find(r=>r.id===hit.id)
   const bounds=def?.zone?'区域 '+def.zone.join(', '):def?.line?'警戒线 '+def.line.join(', ')+' · '+({positive:'正向',negative:'反向',both:'双向'})[def.direction]:''
   details.append(text('div',hit.id+' · '+riskLabel({risk_level:hit.level})+' · '+hit.count+' 人 / 阈值 '+(def?.min_people||1)+' 人'))
   if(def?.hold_ms)details.append(text('small','持续阈值 '+def.hold_ms/1000+' 秒','he-note'))
   if(bounds)details.append(text('small',bounds,'he-note'))
  }
  panel.append(details)
 }
 const track=rule?.observation?.track
 if(track){
  const details=el('details'),samples=track.samples
  details.append(text('summary','查看目标 #'+track.track_id+' 轨迹 · '+samples.length+' 帧'))
  details.append(text('small','本次采集内的临时编号，无法确认身份 · 会话 '+track.session_id,'he-note'))
  details.append(text('div',track.width+' × '+track.height+' · 连续 '+track.required+' 帧确认'+(rule.observation.behavior?' · 采用设备规则':' · 最短停留 '+track.dwell_ms/1000+' 秒')))
  const geometry=(rule.policy?.rules||[]).filter(r=>r.behavior&&rule.hits?.some(hit=>hit.id===r.id))
  details.append(trackDiagram(track,geometry))
  panel.append(details)
 }
 if(data.filename){
  const photo=text('a','查看抓拍 #'+data.id+' 原图','he-link')
  photo.href='/uploads/'+encodeURIComponent(data.filename)
  photo.target='_blank'
  photo.rel='noopener'
  panel.append(photo)
 }
 if(rule?.reason&&!rule.observation?.behavior)panel.append(text('p',rule.reason))
 if(ids.length>1){
  panel.append(text('small','同一事件共 '+ids.length+' 张抓拍，复核结论将应用到全部。','he-note'))
  for(const id of ids){
   const jump=text('button','#'+id,'he-link')
   jump.disabled=id===data.id
   jump.onclick=()=>timeline(id)
   panel.append(jump)
  }
 }
 if(!data.filename)return panel
 const controls=el('div'),message=text('div','','he-note')
 message.setAttribute('role','status')
 function action(label,status,verdict){
  const button=text('button',label,'he-link')
  button.onclick=async()=>{
   if(current!==latest)return
   for(const b of controls.children)b.disabled=true
   const csrf=document.cookie.split('; ').find(c=>c.startsWith('csrf='))?.slice(5)
   try{
    const r=await fetch('/api/events/update',{method:'POST',
     headers:{'Content-Type':'application/json','X-CSRF-Token':csrf||''},
     body:JSON.stringify({filename:data.filename,status,verdict,expected_status:data.status,expected_latest:ids.at(-1),expected_revision:data.revision})})
    if(r.status===409)throw Error('处置状态或证据已更新，请刷新进度后重新核对。')
    if(!r.ok||r.redirected||(await r.json()).status!=='ok')throw Error('复核未确认，请检查登录状态并刷新进度。')
    document.dispatchEvent(new Event('hawkeye:reviewed'))
    document.dispatchEvent(new Event('hawkeye:refresh'))
    if(current===latest&&dialog.open)timeline(data.id)
   }catch(e){message.textContent=e.message}
  }
  controls.append(button)
 }
 if(data.status==='closed')action('重新打开','open')
 else if(data.status==='reviewing'){
  action('有效并关闭','closed','confirmed')
  action('误报并关闭','closed','false_positive')
  action('无法判断并关闭','closed','uncertain')
 }else action('开始复核','reviewing')
 panel.append(controls,message)
 return panel
}

let latest=0
async function timeline(id){
 const current=++latest
 const close=text('button','关闭窗口','he-link')
 close.onclick=()=>dialog.close()
 const refresh=text('button','刷新进度','he-link')
 refresh.onclick=()=>timeline(id)
 const heading=text('h2','事件 #'+id+' · 处置时间线')
 const info=text('div','加载中…','he-note')
 dialog.replaceChildren(heading,info,close,refresh)
 if(!dialog.open)dialog.showModal()
 try{
  const data=await get('/api/events/history?id='+encodeURIComponent(id))
  if(current!==latest)return
  info.textContent=(names[data.status]||data.status)+' · 北京时间 · 按写入顺序'
  dialog.append(reviewPanel(data,current))
  const list=el('ol')
  for(const entry of data.steps){
   const {Kind:k,State:s,Reason:r,Attempt:n}=entry
   let desc=names[s]||s
   if(k==='notice'&&s==='done')desc='服务已确认接收'
   if(s==='queued'&&n)desc='等待重试'
   if(s==='open'&&k==='admin')desc='重新打开'
   const line=text('li',(names[k]||k)+' · '+desc,s)
   line.append(text('span',entry.Time+(n?' · 第 '+n+' 次':'')+(r?' · '+(reasons[r]||r):''),'he-note'))
   list.append(line)
  }
  if(!data.steps.some(x=>x.Kind==='rule'))list.append(text('li','旧事件没有完整的早期处置记录。'))
  dialog.append(list)
 }catch(e){if(current===latest)info.textContent=e.message}
}
document.addEventListener('click',e=>{
 const button=e.target.closest('[data-history]')
 if(button)timeline(button.dataset.history)
})
let generation=0
async function summary(){
 const current=++generation
 const total=document.getElementById('total-count')
 try{
  const d=await get('/api/queue')
  if(current!==generation)return
  if(total)total.textContent=d.alerts
  const info=el('div')
  info.append(text('b','待处理预警 '+d.pending),
   text('div','全部抓拍 '+d.total+' · 预警 '+d.alerts),
   text('small','任务排队 '+d.length+' · 执行中 '+d.running),
   text('small','分析完成 '+d.processed+' · 失败 '+d.failed),
   text('small','通知确认 '+d.sent+' · 失败 '+d.undelivered))
  if(d.storage){
   const disk={ok:'正常',low:'空间不足',unavailable:'不可用',unknown:'待确认'}[d.storage]||'待确认'
   info.append(text('small','数据库 '+(d.database==='ok'?'正常':'待确认')+' · 存储 '+disk+
    (d.disk_free_bytes>=0?' · 余 '+(d.disk_free_bytes/1073741824).toFixed(1)+' GiB':'')))
   if(d.legacy_uploads)info.append(text('small','旧协议上传 '+d.legacy_uploads+' 次，无法跨重试去重'))
  }
  const plot=text('div','近 7 天预警 · 北京时间')
  const week=el('div')
  week.className='he-week'
  const max=Math.max(1,...d.counts)
  d.counts.forEach((n,i)=>{
   const column=text('div',n)
   column.style.overflowWrap='anywhere'
   const bar=el('i')
   bar.style.height=(n?Math.max(2,48*n/max):0)+'px'
   column.append(bar,text('span',d.dates[i].slice(5)))
   week.append(column)
  })
  plot.append(week)
  overview.replaceChildren(info,plot)
 }catch(e){
  if(current!==generation)return
  if(total)total.textContent='—'
  overview.textContent='统计暂不可用 · '+e.message
 }
}
document.addEventListener('hawkeye:refresh',summary)
if(document.getElementById('view-dash')){
 const button=text('button','刷新全库统计','he-link')
 button.onclick=summary
 overview.before(button)
}
summary()
