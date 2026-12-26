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
#he-log h2{font:600 19px/1.5 system-ui;margin:4px 0 12px}
#he-log ol{padding:0;list-style:none}
#he-log li{border-left:2px solid #72d1bf;padding:4px 14px;margin:12px 0;overflow-wrap:anywhere}
#he-log li.failed{border-color:#ffae83}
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
const names={event:'事件',rule:'规则',notice:'通知',analysis:'分析',admin:'管理端',received:'服务器接收',alert:'人员预警',clear:'空场',review:'人工复核',unarmed:'未布防',skipped:'跳过',queued:'排队',processing:'执行中',failed:'失败',done:'完成',interrupted:'上次执行中断',closed:'已关闭',open:'待处理',retry:'手动重试分析',tagged:'更新标签'}
const reasons={invalid_rule:'规则或接收时间异常',disabled:'未开启',attempt_limit:'达到尝试上限',network:'网络异常',timeout:'请求超时',rate_limit:'请求受限',upstream:'上游服务异常',auth:'凭证或权限异常',invalid_endpoint:'服务地址异常',not_configured:'配置不完整',invalid_response:'回执无效',request_rejected:'请求被拒',image_unavailable:'证据不可用',destination_changed:'目标已更改',lease_expired:'处理期限已过',model_or_endpoint:'模型或服务地址异常'}
async function get(path){
 const response=await fetch(path,{cache:'no-store'})
 if(!response.ok||response.redirected)throw Error('请检查登录与服务状态')
 return response.json()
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
  dialog.insertBefore(list,close)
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
