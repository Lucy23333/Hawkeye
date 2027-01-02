import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {boundaries} from './sampling-boundaries.mjs'

const report=boundaries()
const group=(kind,ms,hz)=>report.groups.find(g=>g.kind===kind&&g.durationMs===ms&&g.hz===hz)
const points=method=>method.events.map(e=>[e.frame,e.ms])

test('all 1200 simulated replays partition the original timeline once per rate and scenario',()=>{
  assert.equal(report.origin,'synthetic')
  assert.equal(report.input,'controlled-boxes')
  assert.equal(report.clock,'simulated')
  assert.equal(report.groups.length,45)
  assert.equal(report.groups.flatMap(g=>g.clips).length,1200)
  for(const g of report.groups){
    assert.equal(g.periodMs,1000/g.hz)
    assert.equal(g.phaseCount,g.periodMs/10)
    assert.equal(g.clips.length,g.phaseCount)
    const end=(g.kind==='dwell'?2000:10000)+g.durationMs
    assert.equal(g.sourceFrames,end/10)
    for(const [i,c] of g.clips.entries()){
      assert.equal(c.phaseMs,i*10)
      assert.equal(c.frameCount,Math.ceil((end-c.phaseMs)/g.periodMs))
      assert.equal(c.selected.length,c.frameCount)
      const hits=[]
      for(const [j,p] of c.selected.entries()){
        const ms=c.phaseMs+j*g.periodMs
        const detected=g.kind==='dwell'?ms>=1000&&ms<1000+g.durationMs:
          (ms>=1000&&ms<5000)||(ms>=5000+g.durationMs&&ms<9000+g.durationMs)
        assert.deepEqual(p,{frame:ms/10,ms,detected})
        if(detected)hits.push([p.frame,p.ms])
      }
      for(const m of 'AB')assert.deepEqual(points(c.methods[m]),hits)
      assert.deepEqual(c.missing,[])
    }
  }
})

test('short stays are negatives and exactly three seconds never span three observed seconds',()=>{
  for(const hz of [2,5,10]){
    const short=group('dwell',2900,hz).summary
    assert.equal(short.A.outside,290)
    for(const m of 'CD'){
      assert.equal(short[m].total,0)
      assert.equal(short[m].recall,null)
      const {summary,phaseCount}=group('dwell',3000,hz)
      assert.equal(summary[m].miss,phaseCount)
      assert.deepEqual(summary[m].waitMs,[null,null])
    }
  }
})

test('dwell coverage and duplicate counts are sensitive to phase and rate',()=>{
  for(const [hz,counts] of [[2,[10,20,50]],[5,[10,20,20]],[10,[10,10,10]]]){
    for(const [i,ms] of [3100,3200,3500].entries()){
      const {summary:{C,D},phaseCount}=group('dwell',ms,hz)
      assert.equal(D.match,counts[i])
      assert.equal(D.miss,phaseCount-counts[i])
      assert.equal(D.duplicates,0)
      assert.equal(C.match,D.match)
      assert.equal(C.duplicates,(ms-3000)/10-counts[i])
      assert.equal(C.early+D.early,0)
    }
  }
  const {clips}=group('dwell',3100,5)
  assert.deepEqual(points(clips[9].methods.D),[[409,4090]])
  assert.deepEqual(clips[10].methods.D.missed,[0])
})

test('reentry needs five seconds between empty observations, not just between visits',()=>{
  for(const [hz,counts] of [[2,[0,0,10,20,50]],[5,[0,0,10,20,20]],[10,[0,0,10,10,10]]]){
    for(const [i,ms] of [4900,5000,5100,5200,5500].entries()){
      const {clips,phaseCount,reentryMatches,summary:{C,D}}=group('reentry',ms,hz)
      assert.equal(C.match,2*phaseCount)
      assert.equal(reentryMatches,counts[i])
      assert.equal(D.miss,phaseCount-counts[i])
      assert.equal(D.duplicates,0)
      for(const c of clips){
        const empty=c.selected.filter(p=>p.ms>=5000&&p.ms<5000+ms)
        const reset=empty.at(-1).ms-empty[0].ms>=5000
        assert.deepEqual(c.methods.D.missed,reset?[]:[1])
      }
    }
  }
})

test('identical detections score a second trigger as a duplicate during continuous occupancy',()=>{
  for(const g of report.groups.filter(g=>g.kind==='occlusion')){
    const other=group('reentry',g.durationMs,g.hz)
    assert.equal(g.summary.D.duplicates,other.reentryMatches)
    assert.equal(g.summary.D.match,g.phaseCount)
    for(const [i,c] of g.clips.entries()){
      const paired=other.clips[i]
      assert.deepEqual(c.selected,paired.selected)
      for(const m of 'ABCD')assert.deepEqual(points(c.methods[m]),points(paired.methods[m]))
      assert.equal(c.visits.length,1)
      assert.equal(paired.visits.length,2)
    }
  }
})

test('CLI publishes reproducible evidence only to a new JSON file',t=>{
  const dir=mkdtempSync(join(tmpdir(),'hk-boundaries-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const cli=fileURLToPath(new URL('./sampling-boundaries.mjs',import.meta.url))
  const run=(...args)=>spawnSync(process.execPath,[cli,...args]).status
  const out=join(dir,'report.json')
  assert.equal(run(out+'.txt'),2)
  assert.equal(run(out,'extra'),2)
  assert.equal(run(out),0)
  assert.equal(run(out),1)
  assert.equal(readFileSync(out,'utf8'),JSON.stringify(report)+'\n')
  assert.deepEqual(readdirSync(dir),['report.json'])
})
