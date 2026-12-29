// Synthetic post-detector observations. No camera, inference or elapsed-day claim.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {Presence} from '../web/vision/detection.mjs'
import {score,ratio,summarize} from './metrics.mjs'
import {Tracker} from '../web/vision/tracking.mjs'

import {step,dwell,zone,box,replay,samples,settings} from './offline/lab.mjs'

assert.equal(ratio(0,0),null)
assert.deepEqual(score([[1,2],[4,6]],[0,1,2,7],step),{expected:2,match:1,duplicates:1,outside:2,miss:1,wait:[0]})

for(const batch of ['dev','eval']){
  const cases=samples(batch)
  const hash=createHash('sha256').update(JSON.stringify(cases)).digest('hex')
  const digest=settings.hash[batch]
  assert.equal(hash,digest,'fixture data changed')
  console.log(batch,'5 × 10 clips, 2 Hz, 40 frames each, SHA256',hash)
  // Locked counts make regressions in one strategy visible even when
  // another strategy still passes. Order: match, duplicate, outside, miss.
  const expected=batch==='eval'
    ?{A:[30,259,153,0],B:[30,259,53,0],C:[29,77,2,1],D:[27,0,1,3]}
    :{A:[30,260,145,0],B:[30,260,45,0],C:[30,80,0,0],D:[28,0,0,2]}
  const runs=cases.map(c=>({...c,alarms:replay(c)}))
  for(const mode of 'ABCD'){
    const stats=runs.map(c=>score(c.windows,c.alarms[mode],step))
    const summary=summarize(stats)
    const {match,duplicates,outside,miss}=summary
    assert.deepEqual([match,duplicates,outside,miss],expected[mode])
    assert.equal(summary.expected,30)
    assert.equal(summary.total,runs.reduce((n,c)=>n+c.alarms[mode].length,0))
    assert.equal(match+miss,summary.expected)
    console.log(mode,JSON.stringify(summary))
    if(mode==='D'){
      const failures=runs.filter((_,i)=>stats[i].miss||stats[i].outside||stats[i].duplicates).map(c=>c.id)
      console.log('D exceptions',failures)
      assert.deepEqual(failures,batch==='eval'?['eval-empty-07','eval-stay-04','eval-return-05','eval-return-10']:['dev-return-05','dev-return-10'])
      assert.equal(duplicates,0)
      assert.ok(stats.flatMap(s=>s.wait).every(ms=>ms===dwell))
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
