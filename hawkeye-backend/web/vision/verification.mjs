import './camera-theme.mjs'

const el=id=>document.getElementById(id)
const value=id=>el(id).value
const csrf=()=>document.cookie.split('; ').find(c=>c.startsWith('csrf='))?.slice(5)
const pinned=csrf()
const make=(tag,text)=>{
  const n=document.createElement(tag)
  n.textContent=text
  return n
}
const labels={
  active:'有效',revoked:'已撤销',expired:'已过期',lobby:'大厅',store:'库房',
  day:'08:00 – 18:00',night:'18:00 – 次日 08:00',compare:'模拟比对或人工',manual:'仅人工',
  registered:'已登记授权',deleted:'已删除登记',matched:'模拟比对匹配',confirmed:'已人工确认',
  unmatched:'未匹配',insufficient:'无法核验',candidate:'候选待人工复核',none:'未找到授权候选',
  manual_only:'该对象仅允许人工核验',unchecked:'未判定区域与时段',within:'在授权区域和时段内',
  outside_zone:'超出授权区域',outside_time:'超出授权时段',
  blur:'画面模糊',small:'目标过小',profile:'角度偏大',covered:'存在遮挡',ambiguous:'多人对应不清',
  track:'轨迹不连续',short:'合格帧不足两帧',mixed:'多帧结果不一致'
}
let grants=[],busy=false,refreshTimer
const grant=id=>grants.find(g=>g.id===id)

function controls(){
  const search=value('method')==='search',manual=value('method')==='manual'
  el('claimRow').hidden=el('claim').disabled=el('context').hidden=el('time').disabled=search
  el('sampleRow').hidden=manual
  el('manualRow').hidden=!manual
  el('searchable').disabled=value('mode')==='manual'
  if(el('searchable').disabled)el('searchable').checked=false
  el('register').disabled=busy||!el('consent').checked||grants.some(g=>g.subject===value('subject'))
  el('run').textContent=search?'查找候选':manual?'确认并检查权限':'开始核验'
  el('run').disabled=busy||(!search&&!value('claim'))||(manual&&!el('confirm').checked)
}
function clearResult(){
  el('result').removeAttribute('data-review')
  el('result').removeAttribute('data-scope')
  el('result').textContent=grants.some(g=>g.state==='active')?'选择核验路径和回放条件。':'请先登记有效授权。'
}
function diagram(frames){
  const row=make('div','')
  row.className='frames'
  for(const [i,frame] of frames.entries()){
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg')
    svg.setAttribute('viewBox','0 0 640 480')
    svg.setAttribute('aria-hidden','true')
    function rect([x,y,r,b],kind){
      const box=document.createElementNS(svg.namespaceURI,'rect')
      for(const [key,val] of Object.entries({x,y,width:r-x,height:b-y,class:kind}))box.setAttribute(key,val)
      svg.append(box)
    }
    for(const [id,b] of Object.entries(frame.bodies))rect(b,id==='1'?'first':'second')
    rect(frame.face,'face')
    const fig=make('figure','')
    const info=frame.owner?'#'+frame.owner:labels[frame.issue]
    const caption=make('figcaption','帧 '+(i+1))
    caption.append(make('span',info))
    fig.append(svg,caption)
    row.append(fig)
  }
  return row
}
function render(data,action){
  const previous=value('claim')
  grants=data.grants
  clearTimeout(refreshTimer)
  const active=grants.filter(g=>g.state==='active')
  if(active.length){
    const ms=Math.min(...active.map(g=>g.expires-data.now))
    refreshTimer=setTimeout(()=>request(),ms+50)
  }
  el('claim').replaceChildren(new Option('请选择声明对象',''))
  for(const g of active)el('claim').add(new Option(g.subject+' · '+labels[g.zone]+' · '+labels[g.window],g.id))
  el('claim').value=action==='register'?data.result.grant_id:active.some(g=>g.id===previous)?previous:''
  el('roster').replaceChildren()
  if(!grants.length)el('roster').append(make('p','暂无登记'))
  for(const g of grants){
    const row=make('div',''),info=make('div',''),buttons=make('div','')
    row.className='row'
    buttons.className='actions'
    const badge=make('b',labels[g.state])
    badge.className=g.state
    info.append(make('strong','模拟对象 '+g.subject),badge,
      make('small',[labels[g.zone],labels[g.window],labels[g.mode],g.search?'已同意检索':'不参与检索'].join(' · ')),
      make('small','到期时间 '+new Date(g.expires).toLocaleString('zh-CN',{hour12:false})))
    for(const operation of g.state==='active'?['revoke','delete']:['delete']){
      const title=operation==='revoke'?'撤销':'删除'
      const button=make('button',title)
      if(operation==='delete')button.className='danger'
      button.onclick=()=>{
        if(window.confirm('确定'+title+'模拟对象 '+g.subject+' 的登记？此操作不可撤销。'))request({action:operation,id:g.id})
      }
      buttons.append(button)
    }
    row.append(info,buttons)
    el('roster').append(row)
  }
  el('confirm').checked=false
  clearResult()
  const result=data.result
  if(!result)return
  if(['register','revoke','delete'].includes(action)){
    el('notice').textContent=labels[result.outcome]
    if(action==='register'){
      el('consent').checked=el('searchable').checked=false
      const available=['A','B','C'].find(s=>!grants.some(g=>g.subject===s))
      if(available)el('subject').value=available
    }
    return
  }
  const output=el('result'),candidate=grant(result.grant_id)
  output.dataset.scope=result.scope
  const who=action==='search'?candidate:grant(previous)
  output.replaceChildren(make('strong',labels[result.outcome]+(who?' · '+who.subject:'')))
  const a=result.evidence
  if(a)output.append(make('p',[a.track?'轨迹 #'+a.track:'',a.usable+' 帧可用',labels[a.reason]].filter(Boolean).join(' · ')),
    diagram(a.frames),make('small','合成示意图 · 黄块为模拟脸框，外框为人体轨迹。'))
  output.append(make('p',labels[result.scope]))
  if(candidate){
    output.dataset.review=''
    const review=make('button','转人工复核 '+candidate.subject)
    review.onclick=()=>{
      el('method').value='manual'
      el('claim').value=candidate.id
      clearResult()
      controls()
      el('confirm').focus()
    }
    output.append(review)
  }
  if(action!=='manual'&&['guest-like','drift'].includes(value('sample'))){
    output.dataset.review=''
    output.append(make('p','错误对照样本，匹配结果可能与模拟真值不符。'))
  }
}

async function request(body){
  if(busy)return
  busy=true
  el('notice').textContent=''
  clearResult()
  const inputs=document.querySelectorAll('button,input,select')
  inputs.forEach(n=>n.disabled=true)
  try{
    if(!pinned||csrf()!==pinned)throw Error('登录状态已改变，请重新登录。')
    const options=body?{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':pinned},body:JSON.stringify(body)}:{}
    const response=await fetch('/api/verification',{...options,cache:'no-store',redirect:'error',signal:AbortSignal.timeout(8000)})
    if(response.status===409)throw Error('登记已变更或重复，请刷新状态后再操作。')
    if(!response.ok)throw Error('操作未完成，请核对登录状态、授权和参数。')
    render(await response.json(),body?.action)
  }catch(error){
    el('notice').textContent=error.constructor===Error?error.message:'未能核对服务端状态，请刷新后再试。'
    el('confirm').checked=false
    el('consent').checked=false
    el('result').textContent='状态未确认'
  }finally{
    busy=false
    inputs.forEach(n=>n.disabled=false)
    controls()
  }
}
el('enroll').onchange=e=>{
  if(e.target!==el('consent'))el('consent').checked=false
  controls()
}
el('replay').oninput=e=>{
  if(e.target!==el('confirm'))el('confirm').checked=false
  el('notice').textContent=''
  clearResult()
  controls()
}
el('enroll').onsubmit=e=>{
  e.preventDefault()
  request({action:'register',subject:value('subject'),zone:value('zone'),window:value('window'),
    mode:value('mode'),search:el('searchable').checked,ttl_seconds:Number(value('ttl')),consent:el('consent').checked})
}
el('replay').onsubmit=e=>{
  e.preventDefault()
  const action=value('method'),sample=value('sample')
  if(action==='search')return request({action,sample})
  const data={action,id:value('claim'),zone:value('place'),time:value('time')}
  request(action==='manual'?{...data,confirm:el('confirm').checked}:{...data,sample})
}
el('refresh').onclick=()=>request()
window.addEventListener('pageshow',e=>{if(e.persisted)request()})
document.addEventListener('visibilitychange',()=>{if(!document.hidden)request()})
request()
