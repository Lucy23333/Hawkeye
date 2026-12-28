// Synthetic post-detector observations. The tracker receives boxes only.
// Keep the owner of each box separately for per-person scoring and auditing.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {Tracker,predictionLimitMs} from '../web/vision/tracking.mjs'
import {sampleGaps} from '../web/vision/incident.mjs'
import {score,summarize} from './metrics.mjs'

const dwell=3000
const both=[[0,10000],[0,10000]]
const staggered=[[0,10000],[2000,9000]]
const tie=[[0,10000],[1000,6500]]
const scenes=[
  ['parallel',both],['lanes',staggered],['pass',staggered],['turn',staggered],
  ['merged',both],['front',staggered],['rear',staggered],['weak',staggered],
  ['long',both],['stall',staggered],['step-left',tie],['step-right',tie],
  ['unsampled-pass',staggered],['unsampled-turn',staggered],
  ['unsampled-short',[[0,5500],[1000,5500]]]
]

function observations(name,ms,visits){
  const rows=[]
  const add=(owner,cx,y=180,confidence=.9)=>{
    if(owner!==null&&(ms<visits[owner][0]||ms>visits[owner][1]))return
    rows.push({owner,box:{x:cx-40,y,w:80,h:160,score:confidence}})
  }
  if(name.startsWith('step-')){
    // Both move 40 px at once. One detection has two equally good matches.
    const d=name==='step-left'?1:-1
    const x=320-(ms>=4000?40*d:0)
    add(0,x)
    add(1,x+80*d)
    return rows
  }
  // The camera skips an entire crossing. Both latent paths have the
  // same observed positions. One exchanges sides, the other turns back.
  if(name.startsWith('unsampled-')){
    const dx=ms>=3700&&name==='unsampled-pass'?40:-40
    add(0,320+dx)
    add(1,320-dx)
    return rows
  }
  const t=ms-4000
  const offset=Math.max(-240,Math.min(240,Math.round(t*.06)))
  const overlap=Math.abs(t)<=600
  if(name==='parallel'){
    add(0,200+Math.round(ms/100))
    add(1,400+Math.round(ms/100))
  }else if(name==='lanes'){
    add(0,320+offset,110)
    add(1,320-offset,280)
  }else if(name==='long'&&Math.abs(t)<=1200){
    return [] // live camera, two missing detections
  }else if(name==='merged'&&overlap){
    add(null,320) // no individual can be credited with a merged detection
  }else if(overlap&&['front','rear'].includes(name)){
    if(name==='front')add(0,320+offset)
    else add(1,320-offset)
  }else if(!overlap){
    const dx=name==='turn'?-Math.abs(offset):offset
    const confidence=name==='weak'&&Math.abs(t)<=1000 ? .35 : .9
    add(0,320+dx,180,confidence)
    add(1,320-dx)
  }
  return rows
}

function fixture([name,visits],hz,jitter){
  const frames=[],dt=1000/hz
  for(let i=0;i<=10*hz;i++){
    const variation=jitter&&i>0&&i<10*hz?[.2,-.2,.1,-.1][i%4]:0
    const ms=Math.round((i+variation)*dt)
    if(name.startsWith('unsampled-')&&ms>2500&&ms<3700)continue
    if(name==='stall'&&ms>2300&&ms<5800)continue // no observation at all
    frames.push({ms,rows:observations(name,ms,visits)})
  }
  return {id:name+'-'+hz+(jitter?'-jitter':'-fixed'),name,hz,jitter,visits,frames}
}

// Map a visible box or an evidence sample back to its unique annotation.
// Do not use track numbers as ground truth, even after a temporary loss.
function ownerOf(frame,box){
  const x=Math.round((box[0]+box[2])*320)
  const y=Math.round(box[1]*640)
  const matches=frame.rows.filter(r=>r.box.x+40===x&&r.box.y===y)
  assert.equal(matches.length,1)
  return matches[0].owner
}

function replay({frames},order,pause,review){
  const tracker=new Tracker({strict:true,dwellMs:dwell})
  const alarms=[],trace=[],ids=new Map()
  let previousCount=0
  for(const [index,frame] of frames.entries()){
    const {ms}=frame
    const rows=[...frame.rows]
    if(order==='reverse'||(order==='alternating'&&index%2))rows.reverse()
    const strong=rows.filter(row=>row.box.score>=.5)
    const boxes=rows.map(row=>row.box)
    // Experimental control only. When two people were visible, break
    // unfinished dwell beyond the tracker's 1100 ms prediction horizon.
    if(pause&&previousCount===2&&ms-frames[index-1].ms>predictionLimitMs)tracker.interrupt()
    const {visible,alerts,points}=tracker.observe({seq:index+1,ms,width:640,height:640,boxes})
    previousCount=visible.length
    assert.equal(points.length,strong.length)
    assert.equal(new Set(visible.map(v=>v.id)).size,visible.length)
    // Normalize arbitrary initial numbering by first appearance and owner.
    const assignments=visible.map(v=>[ownerOf(frame,v.box),v.id]).sort(([a],[b])=>a-b)
    for(const [owner,id] of assignments){
      if(!ids.has(id))ids.set(id,ids.size+1)
      trace.push([ms,owner,ids.get(id)])
    }
    for(const a of alerts){
      const {owner,box}=strong[a.point_index]
      const point=points[a.point_index]
      assert.equal(Math.round(point.x*640),box.x+40)
      assert.equal(Math.round(point.y*640),box.y+box.h)
      const samples=a.samples.map(s=>{
        assert.equal(s.ms,frames[s.seq-1].ms)
        assert.ok(s.score>=.5)
        return ownerOf(frames[s.seq-1],s.box)
      })
      assert.equal(samples.at(-1),owner)
      assert.equal(a.samples.at(-1).ms,ms)
      assert.ok(ms-a.samples[0].ms>=dwell)
      assert.ok(assignments.some(([who,id])=>who===owner&&id===a.track_id))
      const mixed=samples.some(who=>who!==owner)
      alarms.push({ms,owner,id:ids.get(a.track_id),mixed})
      if(review){
        const gaps=sampleGaps(a.samples)
        if(gaps.length)review.flagged++
        if(mixed&&gaps.some(i=>samples[i-1]!==samples[i]))review.switchAtGap++
      }
    }
  }
  alarms.sort((a,b)=>a.ms-b.ms||a.id-b.id)
  return {trace,alarms}
}

function measure({visits},{trace,alarms}){
  let switches=0,cleanMatch=0
  const stats=visits.map(([enter,leave],owner)=>{
    const ids=trace.filter(row=>row[1]===owner).map(row=>row[2])
    switches+=ids.filter((id,i)=>i>0&&ids[i-1]!==id).length
    const attributed=alarms.filter(a=>a.owner===owner)
    // Only a full dwell after the labelled entry can match this visit.
    const windows=[[enter+dwell,leave]]
    const stat=score(windows,attributed.map(a=>a.ms),1)
    cleanMatch+=score(windows,attributed.filter(a=>!a.mixed).map(a=>a.ms),1).match
    stat.wait=stat.wait.map(ms=>ms+dwell)
    return stat
  })
  stats.push(score([],alarms.filter(a=>a.owner===null).map(a=>a.ms),1))
  return {stats,switches,cleanMatch,mixed:alarms.filter(a=>a.mixed).length}
}

const cases=[2,5,10].flatMap(hz=>[false,true].flatMap(j=>scenes.map(s=>fixture(s,hz,j))))
const digest=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex')
assert.equal(digest(cases),'cbd600251a70339e5477e6c64ec82249adba3ef5596ce37c9d0f52ca7c2182cd')
console.log('Two-person fixtures',cases.length,'SHA256',digest(cases))

function summary(results){
  const sum=k=>results.reduce((n,r)=>n+r[k],0)
  return {...summarize(results.flatMap(r=>r.stats)),switches:sum('switches'),mixed:sum('mixed'),cleanMatch:sum('cleanMatch')}
}
for(const pause of [false,true]){
  const mode=pause?'pause':'current'
  const review={flagged:0,switchAtGap:0}
  const normal=cases.map(c=>replay(c,'normal',pause,review))
  const results=cases.map((c,i)=>measure(c,normal[i]))
  // Check every time and normalized assignment, including known errors.
  const expected=pause?'f39a0c02e3e89f146c3324ede6f75e889cef01c54c6905544a71c438464737de'
    :'3954b054b26e373c3ddb083d23acf311dc47dad945c3bada4584ad6ba96f6588'
  assert.equal(digest(normal),expected,mode+' trace changed')
  for(const order of ['reverse','alternating']){
    for(const [i,c] of cases.entries()){
      assert.deepEqual(replay(c,order,pause),normal[i],c.id+' '+mode+' '+order)
    }
    console.log(mode,order,'matches normal order in all',cases.length,'clips')
  }
  for(const jitter of [false,true]){
    console.log(mode,jitter?'jitter':'fixed',JSON.stringify(summary(results.filter((_,i)=>cases[i].jitter===jitter))))
  }
  const all=summary(results)
  const {expected:visits,match,duplicates,outside,miss,switches,mixed,cleanMatch}=all
  assert.deepEqual([visits,match,duplicates,outside,miss,switches,mixed,cleanMatch],
    pause?[180,160,6,0,20,53,0,160]:[180,166,6,6,14,53,12,160])
  assert.equal(all.total,normal.reduce((n,r)=>n+r.alarms.length,0))
  console.log(mode,'all',JSON.stringify(all))
  assert.deepEqual(review,pause?{flagged:0,switchAtGap:0}:{flagged:36,switchAtGap:12})
  console.log(mode,'sampling gaps',JSON.stringify(review))
  for(const [name] of scenes){
    const s=summary(results.filter((_,i)=>cases[i].name===name))
    if(s.miss||s.duplicates||s.outside||s.switches||s.mixed){
      console.log(mode,name,JSON.stringify(s))
    }
  }
}
