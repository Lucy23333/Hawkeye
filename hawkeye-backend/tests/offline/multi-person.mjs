import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {Tracker,originalBox,foot} from '../../web/vision/tracking.mjs'
import {summarize} from '../metrics.mjs'
import {standard} from './annotations.mjs'
import {fixtures,tickMs} from './multi-scenes.mjs'
import {publish} from './publish.mjs'
import {compare,rules} from './replay.mjs'

const zone={left:0,top:0,right:1,bottom:1}
const modes=['current','size']
const key=box=>box.join(',')

// Only strong, distinct, in-zone boxes in this cohort. Undo detector order
// using original frame-local indices, without using reference owners.
export function track(samples,sizeRecovery=false,order='normal'){
  const tracker=new Tracker({strict:true,dwellMs:rules.dwellMs,zone,sizeRecovery})
  const ids=new Map(),indices=[],trace=[],alarms=[]
  for(const [i,{frame,ms,boxes}] of samples.entries()){
    const byBox=new Map(boxes.map((b,j)=>[key(originalBox(b,0,0).box),j]))
    assert.equal(byBox.size,boxes.length)
    indices.push(byBox)
    const permutation=boxes.map((_,j)=>j)
    if(order==='reverse'||(order==='alternating'&&i%2))permutation.reverse()
    const result=tracker.observe({seq:i+1,ms,width:640,height:640,boxes:permutation.map(j=>boxes[j])})
    assert.equal(result.points.length,boxes.length)
    assert.deepEqual(result.points,permutation.map(j=>foot(originalBox(boxes[j],0,0).box)))
    assert.equal(new Set(result.visible.map(v=>v.id)).size,result.visible.length)
    const visible=result.visible.map(v=>({box:byBox.get(key(v.box)),id:v.id})).sort((a,b)=>a.box-b.box)
    const tracks=boxes.map(()=>null)
    for(const v of visible){
      assert.equal(tracks[v.box],null)
      if(!ids.has(v.id))ids.set(v.id,ids.size+1)
      tracks[v.box]=ids.get(v.id)
    }
    trace.push(tracks)
    for(const alert of result.alerts){
      const track=ids.get(alert.track_id)
      const evidence=alert.samples.map(s=>{
        const index=s.seq-1,box=indices[index].get(key(s.box))
        assert.equal(trace[index][box],track)
        assert.equal(samples[index].ms,s.ms)
        return {frame:samples[index].frame,ms:s.ms,box}
      })
      const box=permutation[alert.point_index]
      assert.deepEqual(evidence.at(-1),{frame,ms,box})
      alarms.push({track,frame,ms,box,evidence})
    }
  }
  alarms.sort((a,b)=>a.ms-b.ms||a.track-b.track)
  return {trace,alarms}
}

function attribute({samples,labels},{trace,alarms}){
  const {people,owners}=labels
  const lastTrack=new Map(),lastOwner=new Map(),reference=new Map()
  const switches=[],transfers=[]
  for(const [i,{frame,ms}] of samples.entries()){
    reference.set(frame,owners[i])
    assert.equal(owners[i].length,trace[i].length)
    for(const [box,track] of trace[i].entries()){
      const owner=owners[i][box],v=people[owner]
      assert.ok(v.enterMs<=ms&&ms<v.exitMs)
      if(track===null)continue
      const point={frame,ms,box,owner,track}
      if(lastTrack.has(owner)&&lastTrack.get(owner).track!==track){
        switches.push({from:lastTrack.get(owner),to:point})
      }
      if(lastOwner.has(track)&&lastOwner.get(track).owner!==owner){
        transfers.push({from:lastOwner.get(track),to:point})
      }
      lastTrack.set(owner,point)
      lastOwner.set(track,point)
    }
  }
  const matched=new Set(),clean=new Set(),wait=[]
  let duplicates=0,outside=0,early=0,mixed=0
  const events=alarms.map(a=>{
    const evidence=a.evidence.map(e=>({...e,owner:reference.get(e.frame)[e.box]}))
    const owner=evidence.at(-1).owner
    const contaminated=evidence.some(e=>e.owner!==owner)
    if(contaminated)mixed++
    const v=people[owner],delay=a.ms-v.enterMs
    // Unlike region scoring, a person must have completed their own dwell.
    let kind='outside'
    if(!v.shouldAlert||delay<rules.dwellMs){
      outside++
      if(v.shouldAlert)early++
    }else{
      if(!contaminated)clean.add(owner)
      if(matched.has(owner)){kind='duplicate';duplicates++}
      else{kind='match';matched.add(owner);wait.push(delay)}
    }
    return {...a,evidence,owner,kind,early:v.shouldAlert&&delay<rules.dwellMs,mixed:contaminated}
  })
  const missed=people.flatMap((v,i)=>v.shouldAlert&&!matched.has(i)?[i]:[])
  const stats={expected:matched.size+missed.length,match:matched.size,duplicates,outside,miss:missed.length,
    early,wait,cleanMatch:clean.size,mixed,switches:switches.length,transfers:transfers.length}
  return {trace,switches,transfers,events,missed,stats}
}

function totals(clips){
  const result={regionD:summarize(clips.map(c=>c.region.D.stats))}
  for(const mode of modes){
    const stats=clips.map(c=>c[mode].stats)
    result[mode]=summarize(stats)
    for(const k of ['early','cleanMatch','mixed','switches','transfers']){
      result[mode][k]=stats.reduce((n,s)=>n+s[k],0)
    }
  }
  return result
}

export function experiment(){
  const clips=fixtures().map(c=>{
    const {samples,labels}=c
    const index={clips:[{frameCount:samples.length}]}
    const region=compare(index,samples,[{visits:labels.region}],zone,{dx:0,dy:0}).clips[0].methods
    return {...c,region,current:attribute(c,track(samples)),size:attribute(c,track(samples,true))}
  })
  const scenes=[...new Set(clips.map(c=>c.scene))]
  const byScene=Object.fromEntries(scenes.map(s=>[s,totals(clips.filter(c=>c.scene===s))]))
  return {schema:'hawkeye.multi-person.1',origin:'synthetic',input:'controlled-boxes',clock:'simulated',
    tickMs,zone,standard,rules,summary:totals(clips),byScene,clips}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [out,...extra]=process.argv.slice(2)
  if(extra.length||(out!==undefined&&!out.endsWith('.json'))){
    console.error('Usage: node tests/offline/multi-person.mjs [NEW.json]')
    process.exitCode=2
  }else{
    const report=experiment()
    console.log('合成预设框 · 区域 D 与逐人分别计分 · 未运行模型')
    console.table(Object.entries(report.summary).map(([mode,s])=>({mode,...s,waitMs:s.waitMs.join('/')})))
    console.table(Object.entries(report.byScene).flatMap(([scene,g])=>modes.map(mode=>{
      const {match,expected,miss,duplicates,outside,switches,transfers,mixed,cleanMatch}=g[mode]
      return {scene,mode,regionD:g.regionD.match,match,expected,miss,duplicates,outside,switches,transfers,mixed,cleanMatch}
    })))
    if(out){
      try{publish(out,report,Infinity)}
      catch(error){
        console.error(error.code==='EEXIST'?'文件已存在，请指定新文件':'无法保存多人报告')
        process.exitCode=1
      }
    }
  }
}
