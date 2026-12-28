// Offline experiments only. Fixed 640 x 640 view, strong detections, right half.
// No scene IDs, labels or future frames are available to the candidate rules.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {Presence,inZone} from '../web/vision/detection.mjs'
import {score,summarize} from './metrics.mjs'

const zone={left:.5,top:0,right:1,bottom:1}
const dwell=3000
const x=b=>b.x+b.w/2
const y=b=>b.y+b.h
const near=(a,b)=>Math.hypot(x(a)-x(b),y(a)-y(b))<=24

// Allow one empty observation between two confirmed runs of a lone,
// nearby box. Neither interval touching that observation earns dwell time.
class Bridge {
  observe(boxes,inside,ms){
    const r=this.run
    if(!boxes.length&&r&&r.hits>=3&&!r.used&&ms-r.ms<=600){
      r.used=true
      r.pending=true
      return false
    }
    if(boxes.length!==1||!inside){
      this.run=undefined
      return false
    }
    const b=boxes[0]
    if(!r||!near(r.box,b)||ms-r.ms>(r.pending?1100:600)){
      this.run={box:b,ms,hits:1,elapsed:0}
      return false
    }
    if(r.pending){
      r.pending=false
      r.hits=1
    }else{
      r.elapsed+=ms-r.ms
      r.hits++
    }
    r.ms=ms
    r.box=b
    return r.used&&r.hits>=3&&r.elapsed>=dwell
  }
}

// A visible departure needs a continuous path from inside across x=320,
// followed by 1.5 s at least 32 px outside. Empty frames cannot prove it.
class Exit {
  observe(boxes,inside,ms){
    const b=boxes.length===1?boxes[0]:undefined
    if(!b||!this.last||ms-this.ms>600||
       Math.hypot(x(this.last)-x(b),y(this.last)-y(b))>64){
      this.crossed=false
    }else if(x(this.last)>=320&&x(b)<320){
      this.crossed=true
    }
    this.last=b
    this.ms=ms
    if(inside)this.crossed=false
    if(this.crossed&&x(b)<=288)this.since??=ms
    else this.since=undefined
    return this.since!==undefined&&ms-this.since>=1500
  }
}

function replay(frames,{bridge=false,exit=false,fast=false}){
  const p=new Presence(true,dwell)
  let pause=new Bridge(),path=new Exit()
  const alarms=[]
  for(const {ms,boxes,interrupt} of frames){
    if(interrupt||ms-p.previous>3000){
      p.interrupt()
      pause=new Bridge()
      path=new Exit()
    }
    const inside=boxes.filter(b=>inZone(b,zone,0,0)).length
    const resumed=bridge&&pause.observe(boxes,inside,ms)
    const left=exit&&path.observe(boxes,inside,ms)
    const alarm=p.observe(inside,ms)
    if(alarm||(!p.occupied&&resumed)){
      alarms.push(ms)
      p.occupied=true
    }
    if(left||(fast&&!inside&&ms-p.emptySince>=1500))p.occupied=false
  }
  return alarms
}

// Each row specifies the event windows, duration and detector signal.
// Some physical histories deliberately yield exactly the same boxes.
const stay=[[0,4000]], visit=[[0,11000]], twice=[[0,4000],[7000,11000]]
const scenes=[
  ['clean',stay,4000,()=>[400]],
  ['one-miss',stay,4000,miss],
  ['brief-swap',[],4000,miss], // two short visits at the same spot
  ['far-swap',[],4000,t=>t<2000?[400]:t===2000?[]:[520]],
  ['two-misses',[],4000,(t,dt)=>t===2000||t===2000+dt?[]:[400]],
  ['outside-break',[],4000,t=>t===2000?[280]:[400]],
  ['multi-break',[],4000,t=>t<2000?[400,520]:t===2000?[]:[400]],
  ['false-box',[],4000,()=>[400]],
  ['visible-return',twice,11000,crossing],
  ['false-crossing',visit,11000,crossing], // passer-by moves out as occupant is hidden
  ['hidden-return',twice,11000,hidden],
  ['occlusion',visit,11000,hidden],
  ['edge-jitter',visit,11000,t=>t>4000&&t<7000?[316]:[330]],
  ['bystander',visit,11000,t=>t>4000&&t<7000?[240]:[480]],
  ['long-return',[[0,4000],[10000,14000]],14000,t=>t>4000&&t<10000?[]:[400]],
  ['stall',visit,11000,t=>t>3500&&t<7500?null:[400]],
]
function miss(t){return t===2000?[]:[400]}
function hidden(t){return t>4000&&t<7000?[]:[400]}
function crossing(t){
  return [Math.round(Math.max(240,Math.min(360,320-120*Math.min(t-4000,7000-t)/1000)))]
}

function fixture([name,windows,end,observe],hz){
  const dt=1000/hz,frames=[]
  for(let ms=0;ms<=end;ms+=dt){
    const centers=observe(ms,dt)
    if(centers===null)continue // no observation, distinct from an observed empty frame
    const boxes=centers.map(cx=>({x:cx-24,y:180,w:48,h:180,score:.9}))
    frames.push({ms,boxes})
  }
  return {id:name+'-'+hz,name,hz,windows,frames}
}

const modes={D:{},fast:{fast:true},bridge:{bridge:true},exit:{exit:true},both:{bridge:true,exit:true}}
const cases=[2,5,10].flatMap(hz=>scenes.map(scene=>fixture(scene,hz)))
const hash=createHash('sha256').update(JSON.stringify(cases)).digest('hex')
assert.equal(hash,'805291dff82cbe423f33099594c4d7a8b92772ab41a791400b6a32a5ab7370e3')
console.log('Gap controls',cases.length,'clips, 2/5/10 Hz, SHA256',hash)

// Check each alarm time, including known mistakes. A missed visit must
// never cancel out an extra alarm on another clip in the aggregate.
const counts={D:[30,0,3,9],fast:[36,12,3,3],bridge:[33,0,6,6],exit:[33,3,3,6],both:[36,3,6,3]}
function expectedAlarms(name,hz,mode){
  switch(name){
    case 'clean': case 'false-box': case 'stall': return [3000]
    case 'one-miss': case 'brief-swap':
      return ['bridge','both'].includes(mode)?[3000+2000/hz]:[]
    case 'visible-return': case 'false-crossing':
      return ['fast','exit','both'].includes(mode)?[3000,10000]:[3000]
    case 'hidden-return': case 'occlusion': case 'edge-jitter': case 'bystander':
      return mode==='fast'?[3000,10000]:[3000]
    case 'long-return': return [3000,13000]
    default: return []
  }
}
for(const [mode,options] of Object.entries(modes)){
  const failures=[]
  const stats=cases.map(({id,name,hz,windows,frames})=>{
    const alarms=replay(frames,options)
    assert.deepEqual(alarms,expectedAlarms(name,hz,mode),mode+' '+id)
    const result=score(windows,alarms,1)
    if(result.duplicates||result.outside||result.miss)failures.push(id)
    return result
  })
  const summary=summarize(stats)
  const {match,duplicates,outside,miss}=summary
  assert.equal(summary.expected,39)
  assert.deepEqual([match,duplicates,outside,miss],counts[mode])
  console.log(mode,JSON.stringify(summary))
  console.log(mode,'exceptions',failures.join(' '))
}

// Additional timing boundaries, excluded from the cohort above.
const sample=(ms,cx=400)=>({ms,boxes:cx===null?[]:[{x:cx-24,y:180,w:48,h:180,score:.9}]})
const run=(start,n,cx)=>Array.from({length:n},(_,i)=>sample(start+i*500,cx))
const before=[...run(0,4),sample(2000,null)]
assert.deepEqual(replay([...before,...run(2600,4)],modes.bridge),[4100])
assert.deepEqual(replay([...before,...run(2601,4)],modes.bridge),[])
assert.deepEqual(replay([...before,{...sample(2500),interrupt:true},...run(3000,3)],modes.bridge),[])
assert.deepEqual(replay([...run(0,5),...run(6000,5)],modes.both),[])
const atEdge=[...run(0,7,320),...run(3500,3,280)]
for(const [end,alarms] of [[4999,[3000]],[5000,[3000,8500]]]){
  assert.deepEqual(replay([...atEdge,sample(end,280),...run(5500,7,320)],modes.exit),alarms)
}
assert.deepEqual(replay([...atEdge,{...sample(5000,280),interrupt:true},...run(5500,7,320)],modes.exit),[3000])
console.log('Gap and exit timing boundaries PASS')
