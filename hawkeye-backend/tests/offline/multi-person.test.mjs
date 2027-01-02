import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {digest} from './detections.mjs'
import {fixtures} from './multi-scenes.mjs'
import {experiment,track} from './multi-person.mjs'

const report=experiment()
const {clips,byScene,summary}=report
const get=id=>clips.find(c=>c.id===id)
const modes=['current','size']

test('locked source frames and independent visit labels cover eight scenes and twelve schedules each',()=>{
  assert.equal(report.origin,'synthetic')
  assert.equal(report.clock,'simulated')
  assert.equal(digest(JSON.stringify(fixtures())),'95149b490aa996ef169858a803aeb16b14794119304a826c620c46bb082d061c')
  assert.equal(new Set(clips.map(c=>c.id)).size,96)
  for(const {samples,hz,phaseMs,labels} of clips){
    assert.equal(samples.length,10*hz)
    for(const [i,s] of samples.entries()){
      assert.equal(s.ms,phaseMs+i*1000/hz)
      assert.equal(s.frame*50,s.ms)
      assert.equal(labels.owners[i].length,s.boxes.length)
      assert.equal(new Set(labels.owners[i]).size,s.boxes.length)
      for(const b of s.boxes)assert.deepEqual(Object.keys(b),['x','y','w','h','score'])
    }
    const [{enterMs,exitMs}]=labels.region
    for(let t=0;t<10000;t+=50){
      assert.equal(labels.people.some(v=>v.enterMs<=t&&t<v.exitMs),enterMs<=t&&t<exitMs)
    }
  }
})

test('reversing or alternating detector order preserves every normalized track and evidence reference',()=>{
  for(const c of clips){
    for(const size of [false,true]){
      const normal=track(c.samples,size)
      for(const order of ['reverse','alternating']){
        assert.deepEqual(track(c.samples,size,order),normal,c.id+' '+order)
      }
    }
  }
})

test('same visible observations can conceal opposite crossings or replacement',()=>{
  for(const [a,b] of [['pass','turn'],['shift','replace']]){
    for(const left of clips.filter(c=>c.scene===a)){
      const right=get(left.id.replace(a,b))
      assert.deepEqual(left.samples,right.samples)
      assert.deepEqual(left.region,right.region)
      assert.notDeepEqual(left.labels,right.labels)
      for(const mode of modes){
        assert.deepEqual(left[mode].trace,right[mode].trace)
        const triggers=c=>c[mode].events.map(e=>[e.frame,e.track,e.box])
        assert.deepEqual(triggers(left),triggers(right))
      }
    }
  }
  assert.equal(byScene.pass.current.transfers,24)
  assert.equal(byScene.turn.current.transfers,0)
  assert.equal(byScene.pass.current.mixed,0)
  assert.equal(byScene.lanes.current.switches,0)
})

test('the second alert on replacement inherits six observations from the departed owner',()=>{
  const {current,size}=get('replace-original-2-0')
  assert.deepEqual(current.missed,[])
  assert.deepEqual(size.missed,[2])
  const e=size.events[1]
  assert.deepEqual([e.frame,e.ms,e.track,e.owner,e.kind,e.mixed],[90,4500,2,0,'duplicate',true])
  assert.deepEqual(e.evidence.map(x=>x.owner),[1,1,1,1,1,1,0])
  assert.equal(byScene.shift.current.miss,12)
  assert.equal(byScene.shift.size.miss,0)
  assert.equal(byScene.replace.size.miss,12)
  assert.equal(byScene.replace.size.mixed,12)
})

test('two short occupants justify one regional alert and no individual dwell',()=>{
  for(const c of clips.filter(c=>c.scene==='relay')){
    assert.equal(c.region.D.stats.match,1)
    for(const mode of modes){
      const {stats,events}=c[mode]
      assert.equal(stats.expected,0)
      assert.equal(stats.outside,1)
      assert.equal(events[0].mixed,true)
      assert.equal(events[0].kind,'outside')
    }
  }
  assert.equal(byScene.relay.current.recall,null)
})

test('occlusion may rebuild a track without transferring it, while a trio can report too early',()=>{
  const s=byScene.occluded.current
  assert.deepEqual([s.switches,s.transfers,s.duplicates],[12,0,10])
  const {current}=get('trio-original-2-0')
  assert.deepEqual(current.missed,[1,2])
  const e=current.events[1]
  assert.deepEqual([e.owner,e.early,e.kind,e.mixed],[2,true,'outside',true])
  assert.equal(byScene.trio.current.early,12)
  assert.equal(byScene.trio.size.early,0)
})

test('each alarm and switch can be located in the selected source frames',()=>{
  for(const c of clips){
    const indices=new Map(c.samples.map((s,i)=>[s.frame,i]))
    for(const mode of modes){
      const r=c[mode]
      function check(point,id){
        const i=indices.get(point.frame)
        assert.equal(c.samples[i].ms,point.ms)
        assert.equal(r.trace[i][point.box],id)
        assert.equal(c.labels.owners[i][point.box],point.owner)
      }
      for(const {from,to} of [...r.switches,...r.transfers]){
        check(from,from.track)
        check(to,to.track)
        assert.ok(from.ms<to.ms)
      }
      for(const e of r.events){
        check(e,e.track)
        assert.equal(e.evidence.at(-1).frame,e.frame)
        assert.ok(e.ms-e.evidence[0].ms>=3000)
        assert.equal(e.mixed,new Set(e.evidence.map(p=>p.owner)).size>1)
        for(const p of e.evidence)check(p,e.track)
      }
    }
  }
})

test('region and person denominators stay separate, without pooling repeated order checks',()=>{
  const counts=s=>[s.expected,s.total,s.match,s.duplicates,s.outside,s.miss]
  assert.deepEqual(counts(summary.regionD),[96,96,96,0,0,0])
  assert.deepEqual(counts(summary.current),[180,202,144,34,24,36])
  assert.deepEqual(counts(summary.size),[180,202,168,22,12,12])
  const errors=s=>[s.cleanMatch,s.mixed,s.switches,s.transfers]
  assert.deepEqual(errors(summary.current),[144,24,96,72])
  assert.deepEqual(errors(summary.size),[168,24,48,60])
})

test('CLI saves reproducible report without overwriting an existing file',t=>{
  const dir=mkdtempSync(join(tmpdir(),'hk-multi-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const cli=fileURLToPath(new URL('./multi-person.mjs',import.meta.url))
  const run=(...args)=>spawnSync(process.execPath,[cli,...args]).status
  const out=join(dir,'report.json')
  assert.equal(run(out+'.txt'),2)
  assert.equal(run(out,'extra'),2)
  assert.equal(run(out),0)
  assert.equal(run(out),1)
  assert.equal(readFileSync(out,'utf8'),JSON.stringify(report)+'\n')
  assert.deepEqual(readdirSync(dir),['report.json'])
})
