import './camera-theme.mjs'
import {preview} from './rule-preview.mjs'

const el=id=>document.getElementById(id)
const scene=el('scene'),coords=['x1','y1','x2','y2'].map(el)
const csrf=()=>document.cookie.split('; ').find(v=>v.startsWith('csrf='))?.slice(5)
const pinned=csrf()
const labels={cross:'越线 / 逆行',dwell:'区域停留',loiter:'疑似徘徊',crowd:'区域聚集'}
const severity={record:'仅记录',attention:'关注',warning:'警告',emergency:'紧急'}
const limits={dwell:[0,8],loiter:[4,8],crowd:[1,4]}
const zone=()=>[.53,.23,.89,.81]
const line=()=>[.42,.23,.42,.82]
const pad=n=>String(n).padStart(2,'0')
const seconds=i=>(i/4).toFixed(2)+' s'
let head,config,rules=[],selected=0,dirty=false,busy=false,timer,drag,placing=false
let anchor=[.7,.56],run
const current=()=>rules[selected]
const shape=r=>r.line||r.zone
const active=()=>rules.filter(r=>r.enabled)
function error(){
  const names=new Set(['person'])
  for(const [i,r] of rules.entries()){
    const prefix='规则 '+pad(i+1)+' · '
    if(!/^[a-zA-Z0-9_.:-]{1,64}$/.test(r.id)||names.has(r.id))return prefix+'编号须唯一，可用字母、数字及 _ . : -，保留名 person 不可用。'
    names.add(r.id)
    if(shape(r).some(v=>!Number.isFinite(v)||v<0||v>1))return prefix+'坐标应在 0 到 100% 之间。'
    const [x,y,u,v]=shape(r)
    if(r.line){
      if(x===u&&y===v)return prefix+'警戒线的两个端点不能重合。'
    }else{
      if(u-x<=.03||v-y<=.03)return prefix+'请从左上到右下设置区域，宽和高均需大于画面的 3%。'
      const [min,max]=limits[r.behavior]
      if(!Number.isInteger(r.hold_ms)||r.hold_ms<min*1000||r.hold_ms>max*1000)return prefix+'持续时间应为 '+min+' 至 '+max+' 秒。'
    }
    if(r.behavior==='crowd'&&(!Number.isInteger(r.min_people)||r.min_people<2||r.min_people>8))return prefix+'人数必须是 2 至 8 的整数。'
  }
  return ''
}
function status(message=''){
  el('notice').textContent=message
  el('state').dataset.dirty=dirty
  el('state').textContent=head?'V'+head.number+(dirty?' · 未保存':' · 已保存'):'尚未加载'
  el('save').disabled=busy||!dirty||!!error()
  el('export').disabled=busy||!head||dirty
  el('studio').inert=busy
  el('restore').disabled=+el('history').value===head?.number
}
function stop(){
  clearInterval(timer)
  timer=null
  el('play').textContent='播放'
}
function select(index){
  selected=index
  const r=current()
  const scroll=el('list').scrollTop
  el('fields').hidden=!r
  el('reset').disabled=!r
  el('add').disabled=rules.length>=16
  el('list').replaceChildren()
  rules.forEach((item,i)=>{
    const row=document.createElement('div'),button=document.createElement('button')
    const badge=document.createElement('b'),info=document.createElement('span')
    const toggle=document.createElement('input')
    row.className='rule'+(index===i?' selected':'')
    badge.textContent=pad(i+1)
    button.append(badge,info)
    button.setAttribute('aria-pressed',String(index===i))
    button.onclick=()=>select(i)
    toggle.type='checkbox'
    toggle.checked=item.enabled
    toggle.setAttribute('role','switch')
    toggle.onchange=()=>{item.enabled=toggle.checked;changed()}
    row.append(button,toggle)
    el('list').append(row)
  })
  el('list').scrollTop=scroll
  if(r){
    const isLine=!!r.line
    el('ruleID').value=r.id
    el('level').value=r.level
    el('kind').value=r.behavior
    el('holdLabel').hidden=isLine
    el('minLabel').hidden=r.behavior!=='crowd'
    el('directionLabel').hidden=!isLine
    if(isLine){
      el('direction').value=r.direction
      el('constraint').textContent='箭头表示触发方向。仅穿过有限线段才计入，触碰端点不触发。'
    }else{
      const [min,max]=limits[r.behavior]
      Object.assign(el('hold'),{min,max,value:r.hold_ms/1000})
      el('minPeople').value=r.min_people
      el('constraint').textContent='可设 '+min+' 至 '+max+' 秒。'+({crowd:'可见人数阈值为 2 至 8 人。',loiter:'需多次折返，且净位移较小。',dwell:'设为 0 时仍需连续两帧确认。'})[r.behavior]
    }
    syncCoords()
  }
  refresh()
}
function syncCoords(){
  coords.forEach((input,i)=>input.value=Number.isFinite(shape(current())[i])?+(100*shape(current())[i]).toFixed(3):'')
}
function changed(){
  dirty=true
  refresh()
}
function refresh(){
  stop()
  el('count').textContent=active().length+' / '+rules.length+' 已启用'
  rules.forEach((r,i)=>{
    const row=el('list').children[i]
    const small=document.createElement('small')
    small.textContent=labels[r.behavior]+' · '+severity[r.level]
    row.querySelector('span').replaceChildren(r.id||'未命名',small)
    row.querySelector('input').setAttribute('aria-label','启用 '+r.id)
  })
  const issue=error()
  status(issue)
  el('drawHint').textContent=placing?'点击画面放置样本定位点，横向或纵向通行使用该点所在的行或列。':
    current()?'拖动重绘'+(current().line?'警戒线':'区域')+'，拖动圆点微调端点。虚线为其他已启用规则。':'添加一条规则开始绘制。'
  const people=el('people').valueAsNumber
  const invalidGroup=el('sample').value==='group'&&(!Number.isInteger(people)||people<2||people>8)
  run=preview(issue||invalidGroup?[]:active(),el('sample').value,anchor,invalidGroup?2:people)
  el('hits').replaceChildren()
  if(invalidGroup||issue||!run.hits.length){
    const text=document.createElement('small')
    text.textContent=invalidGroup?'请输入 2 至 8 名模拟人员。':issue?'修正配置后可试跑。':active().length?'未命中。可切换场景或重新定位样本。':'暂无启用的规则。'
    el('hits').append(text)
  }
  for(const hit of run.hits){
    const button=document.createElement('button')
    const rule=rules.find(r=>r.id===hit.id)
    button.textContent=seconds(hit.frame)+' · '+hit.id+(hit.target?' · #'+hit.target:' · 聚集')+' · '+severity[rule.level]
    button.onclick=()=>{stop();showFrame(hit.frame)}
    el('hits').append(button)
  }
  el('play').disabled=el('frame').disabled=!!issue||invalidGroup
  draw()
  showFrame(+el('frame').value)
}
function svg(parent,tag,attrs,label){
  const node=document.createElementNS('http://www.w3.org/2000/svg',tag)
  for(const [key,value] of Object.entries(attrs))node.setAttribute(key,value)
  if(label!=null)node.textContent=label
  parent.append(node)
  return node
}
function draw(){
  const layer=el('geometry')
  layer.replaceChildren()
  const order=rules.map((_,i)=>i).filter(i=>i!==selected&&rules[i].enabled)
  if(current())order.push(selected)
  for(const i of order){
    const r=rules[i],focus=i===selected
    if(shape(r).some(n=>!Number.isFinite(n)||n<0||n>1))continue
    const [x,y,u,v]=shape(r).map((n,j)=>n*(j%2?540:960))
    const color=!r.enabled?'#b6c5ca':r.line?'#ffbd62':'#4bf0c9'
    const g=svg(layer,'g',{opacity:focus?1:.66})
    const style={stroke:color,'stroke-width':focus?4:3,'stroke-dasharray':focus?'none':'10 8'}
    if(r.line){
      svg(g,'line',{x1:x,y1:y,x2:u,y2:v,...style})
      // In image coordinates the positive normal of A → B points to (-dy, dx).
      const angle=Math.atan2(v-y,u-x)*180/Math.PI+90
      for(const [dir,offset] of [['positive',0],['negative',180]]){
        if(r.direction!=='both'&&r.direction!==dir)continue
        svg(g,'path',{d:'M0 0H45M32 -11L45 0L32 11',transform:'translate('+[(x+u)/2,(y+v)/2]+') rotate('+(angle+offset)+')',stroke:color,'stroke-width':5})
      }
    }else if(u>x&&v>y){
      svg(g,'rect',{x,y,width:u-x,height:v-y,fill:color,'fill-opacity':focus ? .14 : .04,...style})
    }
    const bx=Math.max(4,Math.min(x+10,907)),by=Math.max(5,Math.min(y-38,500))
    svg(g,'rect',{x:bx,y:by,width:44,height:28,rx:6,fill:color})
    svg(g,'text',{x:bx+22,y:by+20,'text-anchor':'middle',fill:'#092936','font-weight':700,'font-size':18},pad(i+1))
    if(focus)for(const [cx,cy] of [[x,y],[u,v]])svg(g,'circle',{cx,cy,r:8,stroke:color,'stroke-width':4,fill:'#102532'})
  }
}
function showFrame(i){
  el('frame').value=i
  el('time').textContent=seconds(i)
  el('clock').textContent='T + '+seconds(i)
  const actors=el('actors')
  actors.replaceChildren()
  if(placing)svg(actors,'circle',{cx:anchor[0]*960,cy:anchor[1]*540,r:17,stroke:'white','stroke-dasharray':'3 4'})
  if(el('frame').disabled)return
  run.frames[i].forEach(({x,y},j)=>{
    const path=run.frames.slice(0,i+1).map(f=>[f[j].x*960,f[j].y*540].join(',')).join(' ')
    svg(actors,'polyline',{points:path,stroke:'white','stroke-width':3,'stroke-dasharray':'5 6'})
    const g=svg(actors,'g',{transform:'translate('+[x*960,y*540]+')'})
    svg(g,'circle',{r:17,fill:'#fff','fill-opacity':.18,stroke:'white'})
    svg(g,'circle',{r:8,fill:'white'})
    svg(g,'text',{x:0,y:y<.09?38:-24,'text-anchor':'middle',fill:'white','font-weight':700,'font-size':18},'#'+(j+1))
  })
  run.hits.forEach((hit,j)=>el('hits').children[j].setAttribute('aria-current',String(hit.frame===i)))
}

function pointer(e){
  const rect=scene.getBoundingClientRect()
  const unit=n=>Math.min(1,Math.max(0,Math.round(n*1000)/1000))
  return [unit((e.clientX-rect.left)/rect.width),unit((e.clientY-rect.top)/rect.height)]
}
scene.onpointerdown=e=>{
  if(!e.isPrimary||e.button!==0||drag)return
  const p=pointer(e)
  if(placing){
    anchor=p
    el('place').click()
    return
  }
  const r=current()
  if(!r)return
  const rect=scene.getBoundingClientRect()
  const [x,y,u,v]=shape(r)
  const near=(a,b)=>Math.hypot((p[0]-a)*rect.width,(p[1]-b)*rect.height)<16
  const first=near(x,y)
  drag={id:e.pointerId,r,first,start:first?[u,v]:near(u,v)?[x,y]:p,old:shape(r),origin:p}
  scene.setPointerCapture(e.pointerId)
  stop()
}
scene.onpointermove=e=>{
  if(drag?.id!==e.pointerId)return
  const {r,first,start:[a,b]}=drag,[x,y]=pointer(e)
  if(r.line)r.line=first?[x,y,a,b]:[a,b,x,y]
  else r.zone=[Math.min(a,x),Math.min(b,y),Math.max(a,x),Math.max(b,y)]
  syncCoords()
  draw()
}
function endDrag(e){
  if(drag?.id!==e.pointerId)return
  const {r,old,origin}=drag
  if(e.type==='pointerup')scene.onpointermove(e)
  const [x,y]=pointer(e)
  const cancel=e.type!=='pointerup'||Math.hypot(x-origin[0],y-origin[1])<.003
  drag=null
  if(cancel){
    if(r.line)r.line=old
    else r.zone=old
    syncCoords()
    draw()
  }else changed()
}
scene.onpointerup=scene.onpointercancel=scene.onlostpointercapture=endDrag
el('place').onclick=()=>{
  placing=!placing
  el('place').setAttribute('aria-pressed',String(placing))
  refresh()
}
el('reset').onclick=()=>{
  const r=current()
  if(r.line)r.line=line()
  else r.zone=zone()
  syncCoords()
  changed()
}
el('frame').oninput=()=>{stop();showFrame(+el('frame').value)}
el('play').onclick=()=>{
  if(timer){stop();return}
  if(+el('frame').value===40)showFrame(0)
  el('play').textContent='暂停'
  timer=setInterval(()=>{
    const i=+el('frame').value+1
    showFrame(i)
    if(i===40)stop()
  },250)
}
el('sample').onchange=()=>{
  el('peopleLabel').hidden=el('sample').value!=='group'
  el('frame').value=0
  refresh()
}
el('people').oninput=refresh
el('add').onclick=()=>{
  let n=1
  while(rules.some(r=>r.id==='rule-'+n))n++
  rules.push({id:'rule-'+n,enabled:true,behavior:'dwell',zone:zone(),min_people:1,hold_ms:3000,level:'warning'})
  dirty=true
  select(rules.length-1)
  el('list').scrollTop=el('list').scrollHeight
  el('ruleID').select()
}
el('remove').onclick=()=>{
  if(!confirm('从草稿删除这条规则？'))return
  rules.splice(selected,1)
  dirty=true
  select(Math.min(selected,rules.length-1))
}
el('kind').onchange=()=>{
  const r=current(),kind=el('kind').value
  const next={id:r.id,level:r.level,enabled:r.enabled,behavior:kind,min_people:kind==='crowd'?3:1}
  if(kind==='cross')Object.assign(next,{direction:'both',line:line()})
  else Object.assign(next,{zone:r.zone||zone(),hold_ms:{dwell:3000,crowd:2000,loiter:4000}[kind]})
  rules[selected]=next
  dirty=true
  select(selected)
}
el('ruleID').oninput=e=>{current().id=e.target.value;changed()}
el('level').onchange=e=>{current().level=e.target.value;changed()}
el('direction').onchange=e=>{current().direction=e.target.value;changed()}
el('hold').oninput=e=>{
  current().hold_ms=e.target.validity.valid?Math.round(e.target.valueAsNumber*1000):NaN
  changed()
}
el('minPeople').oninput=e=>{current().min_people=e.target.valueAsNumber;changed()}
coords.forEach((input,i)=>input.oninput=()=>{
  shape(current())[i]=input.valueAsNumber/100
  changed()
})

async function load(body){
  if(busy)return
  stop()
  busy=true
  status()
  try{
    if(!pinned||csrf()!==pinned)throw Error('登录状态已变化，请重新登录后刷新页面。')
    const response=await fetch('/api/rules',body?{
      method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':pinned},
      body:JSON.stringify({...body,base:head.key})
    }:{})
    if(response.status===409)throw Error('已有新版本。草稿已保留，请核对后重新读取。')
    if(response.status===400)throw Error('规则校验未通过，请检查编号、范围与阈值。')
    if(!response.ok||response.redirected)throw Error('无法访问规则管理，请检查登录状态和管理员权限。')
    const data=await response.json()
    head=data.history[0]
    config=data.config
    rules=head.rules.map(r=>({...r,hold_ms:r.behavior==='cross'?undefined:(r.hold_ms??0),enabled:!head.disabled.includes(r.id)}))
    el('history').replaceChildren(...data.history.map(v=>{
      const date=new Date(v.created).toLocaleTimeString('zh-CN',{hour12:false})
      return new Option('V'+v.number+(v===head?' 当前':'')+' · '+date+' · '+(v.rules.length-v.disabled.length)+' 条启用'+(v.from?' · 来自 V'+v.from:''),v.number)
    }))
    dirty=busy=false
    el('studio').hidden=false
    select(Math.min(Math.max(0,selected),rules.length-1))
  }catch(e){
    busy=false
    status(e.message)
  }
}
el('history').onchange=()=>status(error())
el('save').onclick=()=>load({
  action:'save',rules:JSON.stringify(rules.map(({enabled,...r})=>r)),
  disabled:rules.filter(r=>!r.enabled).map(r=>r.id).join(',')
})
el('reload').onclick=()=>{if(!dirty||confirm('放弃当前草稿并读取最新版本？'))load()}
el('restore').onclick=()=>{
  const target=+el('history').value
  if(confirm('将 V'+target+' 的配置保存为新版本？'+(dirty?'当前草稿将被替换。':'')))load({action:'restore',target})
}
el('export').onclick=()=>{
  const link=document.createElement('a')
  link.href=URL.createObjectURL(new Blob([JSON.stringify(config,null,2)],{type:'application/json'}))
  link.download='SIM-ENTRY-v'+head.number+'.json'
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),1000)
}
window.addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue=true}})
load()
