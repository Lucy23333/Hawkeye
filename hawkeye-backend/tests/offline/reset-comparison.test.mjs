import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {digest} from './detections.mjs'
import {trigger} from './replay.mjs'
import {boundaries} from './sampling-boundaries.mjs'
import {applyReset,experiment} from './reset-comparison.mjs'

const report=experiment()
const {pairs,settings,summary}=report

test('frozen pair grid and labels are shared by all settings, controls stay separate',()=>{
  assert.equal(report.origin,'synthetic')
  assert.equal(report.clock,'simulated')
  assert.deepEqual(settings,[4000,4500,4800,4900,5000,5100,5500])
  assert.equal(report.rules.resetMs,5000)
  assert.equal(pairs.length,400)
  assert.equal(digest(JSON.stringify(pairs.map(({runs,...p})=>p))),
    'e2ffd49bb8eddf008e384af3d19c10e62188a20b932bc0ff23f15d09570aebf0')
  assert.deepEqual(report.controls,{unchangedDwellClips:400,unchangedMultiRegionClips:96})
})

test('every 5 s baseline reproduces both original D records including waits and missed indices',()=>{
  const {groups}=boundaries()
  for(const {hz,gapMs,phaseMs,runs} of pairs){
    const baseline=runs.find(r=>r.resetMs===5000)
    for(const kind of ['reentry','occlusion']){
      const g=groups.find(x=>x.kind===kind&&x.hz===hz&&x.durationMs===gapMs)
      assert.deepEqual(baseline[kind],g.clips.find(c=>c.phaseMs===phaseMs).methods.D)
    }
  }
})

test('independent sampling grid predicts every reset, trigger frame and half-open return',()=>{
  for(const {hz,gapMs,phaseMs,runs} of pairs){
    const step=1000/hz
    assert.deepEqual(runs.map(r=>r.resetMs),settings)
    for(const r of runs){
      const confirmed=5000+phaseMs+Math.ceil(r.resetMs/step)*step
      const reentry=5000+gapMs
      const reset=confirmed<reentry
      const point=ms=>({ms,frame:ms/10})
      assert.deepEqual(r.resets,reset?[{firstEmpty:point(5000+phaseMs),confirmed:point(confirmed)}]:[])
      const expected=[point(4000+phaseMs)]
      if(reset)expected.push(point(Math.ceil((reentry-phaseMs)/step)*step+phaseMs+3000))
      for(const result of [r.reentry,r.occlusion]){
        assert.deepEqual(result.events.map(({ms,frame})=>({ms,frame})),expected)
        assert.equal(result.stats.outside+result.stats.early,0)
      }
      assert.deepEqual(r.reentry.missed,reset?[]:[1])
      assert.equal(r.occlusion.stats.duplicates,Number(reset))
      assert.equal(r.occlusion.stats.miss,0)
    }
  }
})

test('gains and losses are relative to the same phase, not the easy first visit',()=>{
  assert.deepEqual(summary.map(s=>s.matched),[400,390,220,170,160,40,0])
  for(const s of summary){
    assert.equal(s.pairs,400)
    assert.equal(s.missed,400-s.matched)
    assert.equal(s.duplicates,s.matched)
    assert.equal(s.recovered,Math.max(s.matched-160,0))
    assert.equal(s.lost,Math.max(160-s.matched,0))
    assert.equal(s.added,s.recovered)
    assert.equal(s.avoided,s.lost)
  }
})

test('a 200 ms reduction cannot change 500 ms steps, but changes both faster rates',()=>{
  const gains=report.byHz.map(({hz,summary})=>{
    const row=summary.find(s=>s.resetMs===4800)
    return [hz,row.pairs,row.recovered,row.added]
  })
  assert.deepEqual(gains,[[2,250,0,0],[5,100,40,40],[10,50,20,20]])
  assert.deepEqual(report.byGap.map(g=>g.summary.find(s=>s.resetMs===5000).matched),[0,0,30,50,80])
  for(const groups of [report.byGap,report.byHz]){
    for(const [i,row] of summary.entries()){
      for(const key of Object.keys(row).filter(k=>k!=='resetMs')){
        assert.equal(groups.reduce((n,g)=>n+g.summary[i][key],0),row[key])
      }
    }
  }
})

// Generate observations independently of the paired motion fixtures.
function replay(times,resetMs){
  const samples=times.map(([ms,state],frame)=>({ms,frame,missing:state==='missing',
    boxes:state==='in'?[report.box]:[],weak:[]}))
  const {alarms}=trigger(samples,report.zone,{dx:0,dy:0})
  const result=applyReset(samples,alarms,resetMs)
  if(resetMs===5000)assert.deepEqual(result.alarms,alarms.D)
  return result
}
const visit=start=>[0,1500,3000].map(dt=>[start+dt,'in'])

test('missing inference, stalls and brief presence interrupt empty time without clearing the latch',()=>{
  for(const gap of [
    [[4000],[6500],[7000,'missing'],[9000]],
    [[4000],[5999],[9000]],
    [[4000],[6500,'in'],[9000]]
  ]){
    for(const ms of settings){
      const result=replay([...visit(0),...gap,...visit(9500)],ms)
      assert.deepEqual(result.resets,[])
      assert.equal(result.alarms.length,1)
    }
  }
})

test('reset requires a confirming observation, repeated cycles need fresh empty spans and dwell',()=>{
  const data=[...visit(0),[4000],[7000],[8999],...visit(9000),[13000],[16000],[18000],...visit(18500)]
  assert.deepEqual(replay(data,5000).alarms.map(a=>a.ms),[3000,21500])
  assert.deepEqual(replay(data,4999).alarms.map(a=>a.ms),[3000,12000,21500])
  for(const invalid of [0,-1,NaN,Infinity,500.5,'5000'])assert.throws(()=>replay(data,invalid),RangeError)
})

test('command produces a reproducible, non-overwriting private report',t=>{
  const dir=mkdtempSync(join(tmpdir(),'hk-reset-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const cli=fileURLToPath(new URL('./reset-comparison.mjs',import.meta.url))
  const run=(...args)=>spawnSync(process.execPath,[cli,...args]).status
  const out=join(dir,'report.json')
  assert.equal(run(out+'.txt'),2)
  assert.equal(run(out,'extra'),2)
  assert.equal(run(out),0)
  assert.equal(run(out),1)
  assert.equal(readFileSync(out,'utf8'),JSON.stringify(report)+'\n')
  assert.deepEqual(readdirSync(dir),['report.json'])
})
