import './camera-theme.mjs'

const el=id=>document.getElementById(id)
const csrf=()=>document.cookie.split('; ').find(c=>c.startsWith('csrf='))?.slice(5)
const pinned=csrf()
const names=new Map(Array.from(el('sample').options,o=>[o.value,o.textContent]))
const labels={suspected:'疑似摔倒，需人工复核',clear:'未触发疑似摔倒规则',insufficient:'观测不足，无法判断'}
const outcomes={ok:'模拟摘要 · 已生成',timeout:'模拟超时',denied:'模拟鉴权失败'}
let clips=[],current,busy=false,playback,expiry
const stamp=ms=>(ms>0?'+':'')+ms/1000+' 秒'

function stop(){
  clearInterval(playback)
  playback=null
  el('play').textContent='播放'
}
function draw(index){
  const f=current.frames[index]
  el('scrub').value=index
  el('stamp').textContent=stamp(f.ms)+'  ·  '+(index+1)+' / '+current.frames.length
  el('metrics').textContent=f.visible?'倾角 '+f.pitch+'°　髋部 '+f.hip+'%':'姿态缺失'
  el('pose').setAttribute('visibility',f.visible?'visible':'hidden')
  if(!f.visible)return
  // A side view. Fit the two leg segments between hip and ankle, bending
  // the knee forward. Angles and vertical positions come from this frame.
  const angle=f.pitch*Math.PI/180
  const hip=[190,f.hip*2.2]
  const upper=len=>[hip[0]+len*Math.sin(angle),hip[1]-len*Math.cos(angle)]
  const shoulder=upper(58),head=upper(77)
  const dy=198-hip[1],length=88*Math.cos(f.knee*Math.PI/360)
  const dx=(f.knee>20?1:-1)*Math.sqrt(Math.max(0,length**2-dy**2))
  const ankle=[hip[0]+dx,198]
  const bend=44*Math.sin(f.knee*Math.PI/360)/length
  const knee=[hip[0]+dx/2+dy*bend,hip[1]+dy/2-Math.abs(dx)*bend]
  const hand=[shoulder[0]+12,Math.min(198,shoulder[1]+53)]
  el('limbs').setAttribute('d','M'+ankle+'L'+knee+'L'+hip+'L'+shoulder)
  el('arm').setAttribute('d','M'+shoulder+'L'+hand)
  for(const [id,point] of [['head',head],['hip',hip]]){
    el(id).setAttribute('cx',point[0])
    el(id).setAttribute('cy',point[1])
  }
}

function scope(){
  const facts={}
  if(el('rule').checked)facts.rule=current.finding.state
  if(el('hold').checked)facts.hold_ms=current.finding.hold_ms
  const empty=!Object.keys(facts).length
  el('preview').textContent=empty?'未授权任何字段':JSON.stringify(facts)
  el('confirm').disabled=empty
  el('send').disabled=busy||empty||!el('confirm').checked
}
function select(id){
  stop()
  current=clips.find(c=>c.id===id)
  el('rule').checked=el('hold').checked=el('confirm').checked=false
  el('scenario').value='ok'
  el('workspace').hidden=!current
  el('empty').hidden=!!current
  if(!current){
    for(const id of ['title','expires','stamp','metrics','result','reason','preview','status','summary','payload'])el(id).textContent=''
    el('pose').setAttribute('visibility','hidden')
    el('review').value='pending'
    return
  }
  el('clips').value=current.id
  el('title').textContent=names.get(current.sample)
  el('expires').textContent=new Date(current.expires).toLocaleTimeString('zh-CN',{hour12:false})+' 到期'
  el('review').value=current.review
  const {state,hold_ms,drop,recovery_ms}=current.finding
  el('finding').dataset.state=state
  el('result').textContent=labels[state]
  let reason=state==='insufficient'?'标记前有姿态缺失，请逐帧复核。':'标记时连续低位横姿 '+hold_ms/1000+' 秒。'
  if(state==='suspected'){
    reason+='髋部快速下降画高的 '+drop+'%。'
    reason+=recovery_ms?'在 '+stamp(recovery_ms)+' 确认恢复直立。':'片段内未确认恢复直立。'
  }
  el('reason').textContent=reason
  el('hold').disabled=state==='insufficient'
  const s=current.summary
  el('status').textContent=s?outcomes[s.state]:'尚无模拟记录'
  el('summary').textContent=s?s.text||'未生成摘要。现场结论和人工复核仍保留。':''
  el('payload').hidden=el('clear').hidden=!s
  el('payload').textContent=s?'上次提供 '+JSON.stringify(s.payload):''
  scope()
  draw(8)
}

function render(data,action){
  clips=data.clips
  const full=clips.length>=data.capacity
  el('count').textContent=clips.length+' / '+data.capacity
  el('create').disabled=full
  const notes={review:'已保存人工复核。',delete:'已删除片段及关联记录。',clear:'已清除本次模拟记录。'}
  if(notes[action])el('notice').textContent=notes[action]
  if(full)el('notice').textContent+='片段已满，请删除一段或等待到期。'
  el('clips').disabled=!clips.length
  el('clips').replaceChildren(...clips.map((c,i)=>new Option((i+1)+' · '+names.get(c.sample)+' · '+c.id.slice(0,5),c.id)))
  el('empty').textContent='暂无片段。选择一个模拟动作，生成后可逐帧查看。'
  const id=action==='create'?clips.at(-1)?.id:current?.id
  select(clips.some(c=>c.id===id)?id:clips.at(-1)?.id)
  if(clips.length)expiry=setTimeout(()=>request(),Math.max(50,Math.min(...clips.map(c=>c.expires))-data.now+20))
}

async function request(body){
  if(busy)return
  busy=true
  stop()
  clearTimeout(expiry)
  el('notice').textContent=''
  const controls=document.querySelectorAll('button,input,select')
  controls.forEach(n=>n.disabled=true)
  try{
    if(!pinned||pinned!==csrf())throw Error('登录状态已改变，请重新登录。')
    const options=body?{method:'POST',body:JSON.stringify(body),headers:{'Content-Type':'application/json','X-CSRF-Token':pinned}}:{}
    const response=await fetch('/api/clips',{...options,cache:'no-store',redirect:'error',signal:AbortSignal.timeout(8000)})
    if(response.status===409)throw Error('片段已变更、删除或到期，请刷新后重新选择。')
    if(response.status===429)throw Error('片段已满，请刷新后清理。')
    if(!response.ok)throw Error('操作未完成，请核对登录状态、授权和参数。')
    const data=await response.json()
    busy=false
    controls.forEach(n=>n.disabled=false)
    render(data,body?.action)
  }catch(error){
    busy=false
    clips=[]
    select()
    el('clips').replaceChildren()
    el('count').textContent=''
    el('empty').textContent='状态未确认'
    el('notice').textContent=error.constructor===Error?error.message:'无法读取服务状态，请刷新重试。'
    el('refresh').disabled=false
  }
}
function update(action,fields={}){
  if(current)request({action,id:current.id,revision:current.revision,...fields})
}
el('create').onclick=()=>request({action:'create',sample:el('sample').value,ttl_seconds:Number(el('ttl').value)})
el('refresh').onclick=()=>request()
el('clips').onchange=()=>select(el('clips').value)
el('save').onclick=()=>update('review',{review:el('review').value})
el('delete').onclick=()=>{if(confirm('删除当前片段、复核结果和模拟摘要？'))update('delete')}
el('clear').onclick=()=>update('clear')
for(const id of ['rule','hold','scenario','confirm'])el(id).onchange=()=>{
  if(id!=='confirm')el('confirm').checked=false
  scope()
}
el('send').onclick=()=>update('summarize',{rule:el('rule').checked,hold:el('hold').checked,
  confirm:el('confirm').checked,scenario:el('scenario').value})
el('scrub').oninput=()=>{stop();draw(Number(el('scrub').value))}
for(const [id,index] of [['start',0],['marker',8],['end',20]])el(id).onclick=()=>{stop();draw(index)}
el('play').onclick=()=>{
  if(playback)return stop()
  let index=Number(el('scrub').value)
  if(index===20)index=0
  draw(index)
  el('play').textContent='暂停'
  playback=setInterval(()=>{
    draw(++index)
    if(index===20)stop()
  },250)
}
window.addEventListener('pageshow',e=>{if(e.persisted)request()})
request()
