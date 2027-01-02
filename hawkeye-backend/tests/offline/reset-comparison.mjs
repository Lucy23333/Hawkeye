import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {fixtures} from './multi-scenes.mjs'
import {publish} from './publish.mjs'
import {rules,score,trigger} from './replay.mjs'
import {boundaries} from './sampling-boundaries.mjs'

const settings=Object.freeze([4000,4500,4800,4900,5000,5100,5500])
const flat={dx:0,dy:0}

// B identifies in-zone observations, C already enforces consecutive hits
// and dwell. Only the rearming condition varies. No labels or track IDs here.
export function applyReset(samples,{B,C},resetMs){
  if(!Number.isSafeInteger(resetMs)||resetMs<=0)throw new RangeError('Invalid reset interval')
  const inside=new Set(B.map(p=>p.frame)),eligible=new Set(C.map(p=>p.frame))
  const resets=[],alarms=[]
  let occupied=false,empty,previous
  for(const {frame,ms,missing} of samples){
    if(missing||ms-previous>rules.maxGapMs)empty=undefined
    previous=ms
    if(missing)continue
    if(inside.has(frame)){
      empty=undefined
      if(!occupied&&eligible.has(frame)){
        alarms.push({frame,ms})
        occupied=true
      }
    }else if(occupied){
      empty??={frame,ms}
      if(ms-empty.ms>=resetMs){
        resets.push({firstEmpty:empty,confirmed:{frame,ms}})
        occupied=false
      }
    }
  }
  return {resetMs,resets,alarms}
}

function trials(samples,zone){
  const {alarms}=trigger(samples,zone,flat)
  const base=applyReset(samples,alarms,rules.resetMs)
  assert.deepEqual(base.alarms,alarms.D,'5 s replay differs from Presence')
  return settings.map(ms=>ms===rules.resetMs?base:applyReset(samples,alarms,ms))
}

function restore(selected,box){
  return selected.map(({frame,ms,detected})=>({frame,ms,boxes:detected?[box]:[],weak:[]}))
}

function pair(group,other,{zone,box}){
  assert.equal(other.clips.length,group.clips.length)
  return group.clips.map((a,i)=>{
    const b=other.clips[i]
    assert.equal(a.phaseMs,b.phaseMs)
    assert.deepEqual(a.selected,b.selected)
    const runs=trials(restore(a.selected,box),zone).map(({resetMs,resets,alarms})=>{
      const reentry=score(a.visits,alarms)
      const occlusion=score(b.visits,alarms)
      if(resetMs===rules.resetMs){
        assert.deepEqual(reentry,a.methods.D)
        assert.deepEqual(occlusion,b.methods.D)
      }
      return {resetMs,resets,reentry,occlusion}
    })
    return {gapMs:group.durationMs,hz:group.hz,phaseMs:a.phaseMs,selected:a.selected,
      visits:{reentry:a.visits,occlusion:b.visits},runs}
  })
}

// Compare each phase to itself, not just two aggregate totals.
function secondMatch(run){
  return run.reentry.events.some(e=>e.visit===1&&e.kind==='match')
}

function summarize(pairs){
  return settings.map(resetMs=>{
    let matched=0,duplicates=0,recovered=0,lost=0,added=0,avoided=0
    for(const {runs} of pairs){
      const baseline=runs.find(r=>r.resetMs===rules.resetMs)
      const run=runs.find(r=>r.resetMs===resetMs)
      const hit=secondMatch(run),prior=secondMatch(baseline)
      if(hit)matched++
      if(hit&&!prior)recovered++
      if(!hit&&prior)lost++
      duplicates+=run.occlusion.stats.duplicates
      const change=run.occlusion.stats.duplicates-baseline.occlusion.stats.duplicates
      if(change>0)added+=change
      else avoided-=change
    }
    return {resetMs,pairs:pairs.length,matched,missed:pairs.length-matched,duplicates,
      recovered,lost,added,avoided}
  })
}

// Negative controls are kept out of both paired denominators.
function checkControls(reference){
  let dwell=0
  for(const group of reference.groups.filter(g=>g.kind==='dwell')){
    for(const c of group.clips){
      for(const run of trials(restore(c.selected,reference.box),reference.zone)){
        assert.deepEqual(score(c.visits,run.alarms),c.methods.D)
      }
      dwell++
    }
  }
  const multi=fixtures()
  for(const {samples} of multi){
    const runs=trials(samples,{left:0,top:0,right:1,bottom:1})
    const base=runs.find(r=>r.resetMs===rules.resetMs)
    for(const run of runs)assert.deepEqual(run.alarms,base.alarms)
  }
  return {unchangedDwellClips:dwell,unchangedMultiRegionClips:multi.length}
}

export function experiment(){
  const reference=boundaries()
  const {groups,tickMs,box,zone,standard}=reference
  const pairs=groups.filter(g=>g.kind==='reentry').flatMap(g=>{
    const other=groups.find(o=>o.kind==='occlusion'&&o.hz===g.hz&&o.durationMs===g.durationMs)
    return pair(g,other,reference)
  })
  const by=key=>[...new Set(pairs.map(p=>p[key]))].map(value=>({
    [key]:value,summary:summarize(pairs.filter(p=>p[key]===value))
  }))
  return {schema:'hawkeye.reset-comparison.1',origin:'synthetic',input:'controlled-boxes',
    clock:'simulated',tickMs,box,zone,standard,rules,settings,controls:checkControls(reference),
    summary:summarize(pairs),byHz:by('hz'),byGap:by('gapMs'),pairs}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [out,...extra]=process.argv.slice(2)
  if(extra.length||(out!==undefined&&!out.endsWith('.json'))){
    console.error('Usage: node tests/offline/reset-comparison.mjs [NEW.json]')
    process.exitCode=2
  }else{
    const result=experiment()
    console.log('合成预设框 · 每对分别按重入和持续遮挡计分 · 相对 5000 毫秒基线')
    console.table(result.summary)
    console.table(result.byHz.flatMap(({hz,summary})=>summary.map(s=>({hz,...s}))))
    if(out){
      try{publish(out,result,Infinity)}
      catch(error){
        console.error(error.code==='EEXIST'?'文件已存在，请指定新文件':'无法保存复位对照报告')
        process.exitCode=1
      }
    }
  }
}
