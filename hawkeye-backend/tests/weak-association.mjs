// Synthetic post-detector replay. Only one labelled subject at a time.
// The scenarios and visit labels are never passed to the tracker or filter.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {people} from '../web/vision/detection.mjs'
import {Tracker} from '../web/vision/tracking.mjs'
import {score,summarize} from './metrics.mjs'

const zone={left:.5,top:0,right:1,bottom:1}
const strong=(x=400)=>[x,.9]
const weak=(x=400)=>[x,.35]
const one=[[0,10000]],two=[[0,4000],[5000,10000]]
const still=()=>[strong()]
const blank=()=>[]
const moving=t=>[weak(400+t/10)]
const competing=(t,dt)=>t===1000-dt?[weak(464),[360,.3]]:[weak()]

// Until 4 s the subject stands at x=400. Between 4 and 5 s vary the
// observations independently of whether the second appearance is a new visit.
function gap(during,end=400,resume=5000){
  return (ms,dt)=>ms<=4000?still():ms<resume?during(ms-4000,dt):[strong(end)]
}
const scenes=[
  ['clear',one,still],
  ['empty',[],blank],
  ['weak-only',[],()=>[weak()]],
  ['lost-still',one,gap(blank)],
  ['quick-return',two,gap(blank)],
  ['lost-moving',one,gap(blank,500)],
  ['weak-moving',one,gap(moving,500)],
  ['false-link',two,gap(moving,500)], // identical observations, different visits
  ['fast-moving',one,gap(t=>[weak(400+.14*t)],540)],
  ['false-jump',one,gap((t,dt)=>[weak(t===1000-dt?464:400)])],
  ['false-drift',one,gap(moving)], // apparent motion during occlusion
  ['outside',one,ms=>ms>4000&&ms<5000?[weak(310)]:[strong(350)]],
  ['competing',one,gap(competing)],
  ['competing-right',one,gap(competing,500)],
  ['competing-left',one,gap(competing,320)],
  ['long-cover',one,gap(()=>[weak()],400,7000)],
  ['long-return',[[0,4000],[7000,10000]],gap(()=>[weak()],400,7000)],
  ['before-dwell',one,ms=>ms>=2000&&ms<3000?[weak()]:still()],
  ['blank-before-dwell',one,ms=>ms>=2000&&ms<3000?[]:still()],
  ['short-visits',[],ms=>ms>5000?[]:ms>=2000&&ms<3000?[weak()]:still()],
]

// Feed small synthetic YOLO tensors through the actual person decoder.
// These fixtures have at most two candidates, below the worker's weak cap.
function decode(rows){
  const n=Math.max(1,rows.length)
  const data=new Float32Array(84*n)
  rows.forEach(([cx,confidence],i)=>{
    data[i]=cx
    data[n+i]=270
    data[2*n+i]=48
    data[3*n+i]=180
    data[4*n+i]=confidence
  })
  return people({data,dims:[1,84,n]},.2)
}

function fixture([name,windows,signal],hz){
  const dt=1000/hz,frames=[]
  for(let ms=0;ms<=10000;ms+=dt)frames.push({ms,rows:signal(ms,dt)})
  return {id:name+'-'+hz,name,hz,windows,frames}
}

// Test-only control. Forward lone weak observations only along a continuous
// path anchored by a strong box. Never change the score or invent a box.
class SpeedGate {
  filter(boxes,ms){
    const last=this.last
    this.last=undefined
    const strongBoxes=boxes.filter(b=>b.score>=.5)
    if(boxes.length!==1)return strongBoxes
    const [b]=boxes
    if(b.score<.5){
      if(!last||ms-last.ms>600||ms-last.anchor>=1500)return []
      const distance=Math.hypot(b.x+b.w/2-last.cx,b.y+b.h-last.foot)
      if(distance>2.5*last.width*(ms-last.ms)/1000)return []
    }
    this.last={cx:b.x+b.w/2,foot:b.y+b.h,width:b.w,ms,anchor:b.score>=.5?ms:last.anchor}
    return boxes
  }
}

function replay(frames,mode){
  const tracker=new Tracker({strict:true,dwellMs:3000,zone})
  const gate=new SpeedGate()
  const alarms=[],ids=[],departures=[]
  for(const [index,{ms,rows}] of frames.entries()){
    const decoded=decode(rows)
    const strongBoxes=decoded.filter(b=>b.score>=.5)
    let boxes=decoded
    if(mode==='strong')boxes=strongBoxes
    if(mode==='single'&&decoded.length>1)boxes=strongBoxes
    if(mode==='gate')boxes=gate.filter(decoded,ms)
    const nextId=tracker.next
    const result=tracker.observe({seq:index+1,ms,width:640,height:640,boxes})
    if(!strongBoxes.length){
      assert.equal(tracker.next,nextId)
      assert.equal(result.alerts.length,0)
    }
    assert.equal(result.points.length,strongBoxes.length)
    assert.equal(result.visible.length,strongBoxes.length)
    for(const target of result.visible){
      if(ids.at(-1)!==target.id)ids.push(target.id)
    }
    for(const id of result.departed)departures.push([id,ms])
    for(const alert of result.alerts){
      assert.ok(result.visible.some(v=>v.id===alert.track_id))
      assert.ok(alert.samples.every((s,i)=>s.score>=.5&&(!i||s.seq===alert.samples[i-1].seq+1)))
      assert.equal(alert.samples.at(-1).ms,ms)
      assert.ok(ms-alert.samples[0].ms>=3000)
      alarms.push(ms)
    }
  }
  return {alarms,ids,departures}
}

const cases=[2,5,10].flatMap(hz=>scenes.map(scene=>fixture(scene,hz)))
const digest=createHash('sha256').update(JSON.stringify(cases)).digest('hex')
console.log('Weak association',cases.length,'clips, 2/5/10 Hz, SHA256',digest)
assert.equal(digest,'0766227026a64f65bd101d8ca4649290ec135865191b968ba75a6fd2c7e65888')

// Only the assertions see labels. Pin observed errors as well as successes.
// A new ID must earn its own 3 s dwell. The old ID expires 1.5 s after
// the first missing strong sample, rounded up to the next observation.
function expected(name,hz,mode){
  const dt=1000/hz
  const expiry=dt+Math.ceil(1500/dt)*dt
  if(name==='weak-only'||name==='empty')return {alarms:[],ids:[],departures:[]}
  if(name==='short-visits')return {alarms:[],ids:[1],departures:[[1,5000+expiry]]}
  if(name==='before-dwell'||name==='blank-before-dwell')return {alarms:[6000],ids:[1],departures:[]}
  const long=name==='long-cover'||name==='long-return'
  const split=long||name==='lost-moving'||
    (['weak-moving','false-link'].includes(name)&&mode==='strong')||
    (name==='fast-moving'&&['strong','gate'].includes(mode))||
    (name==='false-jump'&&['current','single'].includes(mode))||
    (name==='false-drift'&&mode!=='strong')||
    (name==='competing'&&mode==='current')||
    name==='competing-right'||
    (name==='competing-left'&&mode!=='current')
  if(split)return {alarms:[3000,long?10000:8000],ids:[1,2],departures:[[1,4000+expiry]]}
  return {alarms:[3000],ids:[1],departures:[]}
}

// match, duplicate, outside, miss, ID changes in one visit, joined visits
const counts={
  strong:[57,18,0,3,18,3],
  current:[54,18,0,6,18,6],
  single:[54,18,0,6,18,6],
  gate:[54,18,0,6,18,6],
}
for(const mode of Object.keys(counts)){
  const failures=[]
  let switches=0,merged=0
  const stats=cases.map(({id,name,hz,windows,frames})=>{
    const {alarms,ids,departures}=replay(frames,mode)
    assert.deepEqual({alarms,ids,departures},expected(name,hz,mode),mode+' '+id)
    const result=score(windows,alarms,1)
    if(windows.length===1)switches+=ids.length-1
    if(windows.length===2&&ids.length===1)merged++
    if(result.duplicates||result.outside||result.miss)failures.push(id)
    return result
  })
  const summary=summarize(stats)
  const {match,duplicates,outside,miss}=summary
  assert.equal(summary.expected,60)
  assert.deepEqual([match,duplicates,outside,miss,switches,merged],counts[mode])
  console.log(mode,JSON.stringify({...summary,switches,merged}))
  console.log(mode,'exceptions',failures.join(' '))
}
