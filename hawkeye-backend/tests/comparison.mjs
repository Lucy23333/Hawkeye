// Synthetic post-detector observations. No camera, inference or elapsed-day claim.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {Presence,inZone} from '../web/vision/detection.mjs'
import {Tracker} from '../web/vision/tracking.mjs'

const step=500, dwell=3000, zone={left:.5,top:0,right:1,bottom:1}
const box=x=>({x:x-24,y:180,w:48,h:180,score:.91})
const scenarioNames=['empty','outside','brief','stay','return']

// Inclusive event windows are scene labels, fixed before generating detections.
// A missed frame, hallucination or short exit must not change the labels.
function fixture(batch,scene,i){
  const id=batch+'-'+scene+'-'+String(i).padStart(2,'0')
  const start=2+i%4+(batch==='dev'?1:0)
  const end=start+8+i%3
  const again=end+(i%5===0?8:13)
  const windows=scene==='return'?[[start,end],[again,again+8]]:scene==='stay'?[[start,end]]:[]
  const frames=Array.from({length:40},(_,t)=>{
    let x=420+(batch==='dev'?5:11)*i+t%3
    let visible=false
    switch(scene){
      case 'empty': visible=batch==='eval'&&i===7&&t>=4&&t<=11; break
      case 'outside': visible=t>=start&&t<=end; x=(batch==='dev'?80:120)+5*t; break
      case 'brief': visible=t>=start&&t<start+3+i%4; break
      case 'stay': visible=t>=start&&t<=end&&!(batch==='eval'&&i===4&&t===start+4); break
      case 'return': visible=(t>=start&&t<=end)||(t>=again&&t<=again+8); break
    }
    return visible?[box(x)]:[]
  })
  return {id,windows,frames}
}

function replay({frames}){
  const p=new Presence(true,dwell)
  const alarms={A:[],B:[],C:[],D:[]}
  let first
  for(const [t,boxes] of frames.entries()){
    const inside=boxes.filter(b=>inZone(b,zone,0,0)).length
    if(boxes.length)alarms.A.push(t)
    if(inside){
      alarms.B.push(t)
      first??=t
      if(t-first+1>=3&&(t-first)*step>=dwell)alarms.C.push(t)
    }else first=undefined
    if(p.observe(inside,t*step))alarms.D.push(t)
  }
  return alarms
}

function score(windows,alarms){
  const seen=new Set(),wait=[]
  let duplicates=0,outside=0
  for(const t of alarms){
    const index=windows.findIndex(([lo,hi])=>lo<=t&&t<=hi)
    if(index<0)outside++
    else if(seen.has(index))duplicates++
    else{
      seen.add(index)
      wait.push((t-windows[index][0])*step)
    }
  }
  return {expected:windows.length,match:seen.size,duplicates,outside,miss:windows.length-seen.size,wait}
}
const ratio=(n,d)=>d?Number((n/d).toFixed(4)):null
assert.equal(ratio(0,0),null)
assert.deepEqual(score([[1,2],[4,6]],[0,1,2,7]),{expected:2,match:1,duplicates:1,outside:2,miss:1,wait:[0]})
const quantile=(a,p)=>a.length?[...a].sort((x,y)=>x-y)[Math.ceil(a.length*p)-1]:null

for(const batch of ['dev','eval']){
  const cases=scenarioNames.flatMap(scene=>Array.from({length:10},(_,i)=>fixture(batch,scene,i+1)))
  const hash=createHash('sha256').update(JSON.stringify(cases)).digest('hex')
  const digest=batch==='eval'?'01bd3003b6e5803fc58c5f96824fd0f40127603a0706ff13534b38436c5c4810'
    :'232627f80241ada3a960dabbc32f3adfc00591811d9e83ad2010ac68f84d0734'
  assert.equal(hash,digest,'fixture data changed')
  console.log(batch,'5 × 10 clips, 2 Hz, 40 frames each, SHA256',hash)
  // Locked counts make regressions in one strategy visible even when
  // another strategy still passes. Order: match, duplicate, outside, miss.
  const expected=batch==='eval'
    ?{A:[30,259,153,0],B:[30,259,53,0],C:[29,77,2,1],D:[27,0,1,3]}
    :{A:[30,260,145,0],B:[30,260,45,0],C:[30,80,0,0],D:[28,0,0,2]}
  const runs=cases.map(c=>({...c,alarms:replay(c)}))
  for(const mode of 'ABCD'){
    const stats=runs.map(c=>score(c.windows,c.alarms[mode]))
    const sum=k=>stats.reduce((n,s)=>n+s[k],0)
    const total=runs.reduce((n,c)=>n+c.alarms[mode].length,0)
    const wait=stats.flatMap(s=>s.wait)
    assert.deepEqual(['match','duplicates','outside','miss'].map(sum),expected[mode])
    assert.equal(sum('expected'),30)
    assert.equal(sum('match')+sum('duplicates')+sum('outside'),total)
    assert.equal(sum('match')+sum('miss'),sum('expected'))
    console.log(mode,JSON.stringify({expected:sum('expected'),total,match:sum('match'),duplicates:sum('duplicates'),
      outside:sum('outside'),miss:sum('miss'),precision:ratio(sum('match'),total),recall:ratio(sum('match'),sum('expected')),
      waitMs:[quantile(wait,.5),quantile(wait,.95)]}))
    if(mode==='D'){
      const failures=runs.filter((_,i)=>stats[i].miss||stats[i].outside||stats[i].duplicates).map(c=>c.id)
      console.log('D exceptions',failures)
      assert.deepEqual(failures,batch==='eval'?['eval-empty-07','eval-stay-04','eval-return-05','eval-return-10']:['dev-return-05','dev-return-10'])
      assert.equal(sum('duplicates'),0)
      assert.ok(wait.every(ms=>ms===dwell))
    }
  }
}

// Different cohort: A and B overlap, then A leaves. Match by position in
// each person's annotated window. Reversing detector order is not an ID swap.
let area=0,perPerson=0,switches=0
for(let i=0;i<10;i++){
  const p=new Presence(true,dwell), tracker=new Tracker({strict:true,dwellMs:dwell,zone})
  const ids=new Map(),seen=new Set()
  const positions=[365+i,540-i]
  for(let t=0;t<23;t++){
    const boxes=positions.flatMap((x,j)=>t>=j*5&&t<=j*5+12?[box(x)]:[])
    if(t%2)boxes.reverse()
    if(p.observe(boxes.length,t*step))area++
    const {visible,alerts}=tracker.observe({seq:t+1,ms:t*step,width:640,height:640,boxes})
    for(const target of visible){
      const center=Math.round((target.box[0]+target.box[2])*320)
      assert.ok(positions.includes(center))
      if(ids.has(center)&&ids.get(center)!==target.id)switches++
      ids.set(center,target.id)
    }
    for(const alert of alerts){
      const person=positions.findIndex(x=>ids.get(x)===alert.track_id)
      assert.ok(person>=0&&!seen.has(person))
      assert.equal(t,person*5+6)
      seen.add(person)
      perPerson++
    }
  }
}
assert.deepEqual([area,perPerson,switches],[10,20,0])
console.log('Separate overlap fixtures: 10 scenes, 20 visits, area',area,'per person',perPerson,'ID switches',switches)

const day=new Presence(true,dwell)
let triggers=0
for(let t=0;t<24*3600*1000;t+=step){
  const alarm=day.observe(t%60000<10000?1:0,t)
  assert.equal(alarm,t%60000===dwell)
  if(alarm)triggers++
}
assert.equal(triggers,1440)
console.log('Virtual 24h Presence only, 172800 ticks, 1440 entries and resets PASS')
