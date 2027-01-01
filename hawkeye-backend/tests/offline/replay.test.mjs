import test from 'node:test'
import assert from 'node:assert/strict'
import {box,samples,replay as lab,step,zone} from './lab.mjs'
import {visit,newProject} from './annotations.mjs'
import {geometry,seal} from './detections.mjs'
import {example} from './replay-example.mjs'
import {compare,parseZone,replay,trigger} from './replay.mjs'

const flat={dx:0,dy:0}
const point=(ms,frame,boxes=[box(400)])=>({ms,frame,boxes,weak:[]})
const frames=times=>times.map((ms,i)=>point(ms,i))
const single=(rows,visits)=>compare({clips:[{frameCount:rows.length}]},rows,[{visits}],zone,flat)
const msOf=events=>events.map(e=>e.ms)

test('the same 100 controlled clips reproduce every original 2 Hz alarm and score count',()=>{
  const locked={
    dev:[[30,260,145,0],[30,260,45,0],[30,80,0,0],[28,0,0,2]],
    eval:[[30,259,153,0],[30,259,53,0],[29,77,2,1],[27,0,1,3]]
  }
  for(const split of ['dev','eval']){
    const fixtures=samples(split)
    const rows=fixtures.flatMap((c,i)=>c.frames.map((boxes,j)=>{
      const frame=i*40+j
      return point(frame*step,frame,boxes)
    }))
    const labels=fixtures.map((c,i)=>({visits:c.windows.map(([a,b])=>visit((40*i+a)*step,(40*i+b+1)*step))}))
    const index={clips:fixtures.map(c=>({id:c.id,frameCount:c.frames.length}))}
    const {clips,summary}=compare(index,rows,labels,zone,flat)
    for(const [i,c] of fixtures.entries()){
      const original=lab(c)
      for(const m of 'ABCD'){
        const actual=clips[i].methods[m].events.map(e=>e.frame-40*i)
        assert.deepEqual(actual,original[m],c.id+' '+m)
      }
    }
    assert.deepEqual(Object.values(summary).map(s=>[s.match,s.duplicates,s.outside,s.miss]),locked[split])
  }
})

test('fractional times, half-open adjacent visits, early repeats and short stays score once per frame',()=>{
  const rows=frames([0,100,2999.9,3000,3099.99,3100,6100,6200])
  const {clips,summary}=single(rows,[visit(0,100),visit(100,3100),visit(3100,6100)])
  assert.deepEqual(summary.A,{expected:2,total:8,match:2,duplicates:3,outside:3,miss:0,
    precision:.25,recall:1,waitMs:[0,0],early:5})
  assert.deepEqual(clips[0].methods.A.events.map(e=>e.visit),[0,1,1,1,1,2,null,null])
  assert.deepEqual(clips[0].methods.D.events,[{frame:3,ms:3000,visit:1,kind:'match',early:true}])
  assert.deepEqual(clips[0].methods.D.missed,[2])
})

test('area alarms use the padded foot point, strong boxes only and at most one trigger per time',()=>{
  const rows=[point(0,0,[box(100)]),point(1,1,[box(320),box(390)]),point(2,2,[])]
  rows[2].weak=[{...box(420),score:.49}]
  const {alarms,weakOnly}=trigger(rows,zone,flat)
  assert.deepEqual(msOf(alarms.A),[0,1])
  assert.deepEqual(msOf(alarms.B),[1])
  assert.deepEqual(weakOnly,[{frame:2,ms:2}])
  const middle=parseZone('0.5,0.6,1,0.7')
  assert.equal(trigger(rows,middle,{dx:0,dy:160}).alarms.B.length,1)
  assert.equal(trigger(rows,middle,flat).alarms.B.length,0)
  assert.equal(trigger(rows,parseZone('0,0,1,1'),{dx:128,dy:0}).alarms.B.length,1)
  for(const bad of ['0,0,0,1','-1,0,1,1','0,0,2,1','0,,1,1','1,0,0,1','0,1,1,1','0,0,1','0,0,1,NaN']){
    assert.throws(()=>parseZone(bad),/区域/)
  }
})

test('missed inference and long gaps interrupt dwell without proving departure',()=>{
  const rows=frames([0,1500,2000,3000,4000,6000,6001,9002,10502,12002])
  rows[2]={frame:2,ms:2000,missing:'inference'}
  const {alarms,missing}=trigger(rows,zone,flat)
  assert.deepEqual(missing,[{frame:2,ms:2000}])
  assert.deepEqual(msOf(alarms.C),[6000,6001,12002])
  assert.deepEqual(msOf(alarms.D),[6000])
  const gap=frames([0,100,3100.01,3200,6100.01])
  assert.deepEqual(msOf(trigger(gap,zone,flat).alarms.C),[6100.01])
  assert.deepEqual(msOf(trigger(frames([0,3000]),zone,flat).alarms.D),[])
})

test('five seconds of confirmed absence resets D, a missing slot breaks that evidence',()=>{
  const rows=frames([0,1500,3000,4000,6500,9000,9100,10500,12100])
  for(const i of [3,4,5])rows[i].boxes=[]
  const visits=[visit(0,3500),visit(9100,12500)]
  assert.deepEqual(msOf(single(rows,visits).clips[0].methods.D.events),[3000,12100])
  rows[5].ms=8999
  assert.equal(single(rows,visits).summary.D.miss,1)
  rows[5].ms=9000
  rows[4]={frame:4,ms:6500,missing:'inference'}
  const {summary}=single(rows,visits)
  assert.equal(summary.D.miss,1)
  assert.equal(summary.C.match,2)
})

test('the controlled marker sequence exposes exact-dwell and rapid-return misses separately',()=>{
  const {clips,summary,input}=example()
  assert.equal(input,'controlled-boxes')
  assert.deepEqual(Object.values(summary).map(s=>[s.total,s.match,s.duplicates,s.outside,s.miss,s.early]),
    [[140,3,91,46,0,90],[123,3,91,29,0,90],[4,2,2,0,1,0],[1,1,0,0,2,0]])
  assert.deepEqual(clips[2].methods.D.missed,[0])
  assert.deepEqual(clips[3].methods.D.missed,[1])
  assert.deepEqual(msOf(clips[3].methods.D.events),[11000])
  assert.deepEqual(summary.D.waitMs,[3000,3000])
  const negative=single([point(0,0,[])],[]).summary.A
  assert.deepEqual([negative.precision,negative.recall,...negative.waitMs],[null,null,null,null])
})

test('a clip cut starts a fresh state even when the last clip was occupied',()=>{
  const rows=frames([0,100,3000,3100,3200,6100])
  const index={clips:[{frameCount:3},{frameCount:3}]}
  const labels=[{visits:[visit(0,3100)]},{visits:[visit(3100,6200)]}]
  const {summary,clips}=compare(index,rows,labels,zone,flat)
  assert.equal(summary.D.match,2)
  assert.deepEqual(msOf(clips[1].methods.C.events),[6100])
})

test('both independent artifacts must bind to the current timeline, detector and complete project',()=>{
  const index={schema:'hawkeye.video.1',origin:'synthetic',sourceId:'v-test',sha256:'test',
    nextDeleteAt:new Date(Date.now()+60000).toISOString(),durationMs:4000,width:640,height:640,frames:3,
    clips:[{id:'test',startMs:0,endMs:4000,firstFrame:0,frameCount:3}]}
  const video={index,timesMs:[0,1000,3000]},project=newProject(index)
  const detector={geometry:geometry(index),kind:'controlled'}
  const trace=seal(structuredClone(index),structuredClone(detector),'1.2.3.4',frames(video.timesMs))
  const run=(p=project,t=trace)=>replay(video,p,t,detector,zone,'dev')
  assert.throws(()=>run(),/未标注/)
  project.labels[0].visits=[visit(0,4000)]
  const first=run()
  assert.deepEqual(run(),first)
  assert.equal(first.summary.D.match,1)
  project.labels[0].visits=[]
  const second=run()
  assert.notEqual(second.projectSha256,first.projectSha256)
  assert.equal(second.summary.D.outside,1)
  assert.equal(second.summary.D.total,first.summary.D.total)
  for(const [change,reason] of [
    [(p,t)=>p.index.sha256='wrong',/索引/],[(p,t)=>t.body.index.sourceId='other',/索引/],
    [(p,t)=>t.body.samples[1].ms++,/时刻/],[(p,t)=>t.body.detector.kind='other',/参数/],
    [(p,t)=>t.body.samples[0].boxes=[],/摘要/],[(p,t)=>p.labels[0].id='other',/错位/]
  ]){
    const p=structuredClone(project),t=structuredClone(trace)
    change(p,t)
    assert.throws(()=>run(p,t),reason)
  }
})
