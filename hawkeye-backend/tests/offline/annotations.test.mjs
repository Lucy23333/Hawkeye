import test from 'node:test'
import assert from 'node:assert/strict'
import {newProject,checkProject,visit} from './annotations.mjs'
import {edit} from './annotate.mjs'
import {parseManifest} from './materials.mjs'

const index={schema:'hawkeye.video.1',origin:'synthetic',sourceId:'v-0123456789abcdef',
  nextDeleteAt:'2099-01-01T00:00:00.000Z',sha256:'a'.repeat(64),durationMs:15000,
  width:160,height:96,frames:150,clips:[
    {id:'c-0123456789abcdef',startMs:100,endMs:5100,firstFrame:1,frameCount:50},
    {id:'c-1123456789abcdef',startMs:5100,endMs:15000,firstFrame:51,frameCount:99}
  ]}
const fresh=()=>newProject(structuredClone(index))
const strict=p=>checkProject(p,index,{complete:true})

test('unmarked, confirmed empty, brief occupancy and reset are distinct',()=>{
  const p=fresh()
  assert.equal(checkProject(p,index).pending,2)
  edit(p,'1 empty')
  assert.throws(()=>strict(p),/未标注/)
  edit(p,'2 5200 8100')
  assert.deepEqual(strict(p),{clips:2,pending:0,empty:1,visits:1,expected:0})
  edit(p,'1 reset')
  assert.equal(p.labels[0].visits,null)
  assert.throws(()=>strict(p),/未标注/)
})

test('duration uses independent 3000 ms standard and absolute original time',()=>{
  for(const duration of [1,2900,2999,3000,3001,3100,3200,3500]){
    const p=fresh()
    edit(p,'2 5300 '+(5300+duration))
    assert.equal(checkProject(p,index).expected,Number(duration>=3000))
    assert.equal(p.labels[1].visits[0].enterMs,5300)
  }
})

test('adjacent intervals, exact clip edges and rapid return remain separate on round-trip',()=>{
  const p=fresh()
  edit(p,'1 100 3100 3100 5100')
  edit(p,'2 5100 8100 8101 15000')
  const copy=parseManifest(JSON.stringify(p))
  assert.deepEqual(copy,p)
  assert.deepEqual(strict(copy),{clips:2,pending:0,empty:0,visits:4,expected:3})
  assert.deepEqual(copy.labels[1].visits,[visit(5100,8100),visit(8101,15000)])
})

test('bad replacements leave the prior label intact',()=>{
  const p=fresh()
  edit(p,'1 100 200')
  const before=structuredClone(p)
  for(const line of ['1 99 200','1 100 5101','1 200 200','1 300 200','1 300 500 400 600',
    '1 500 600 200 300','1 100 200 300','1 100 200.1','2 0 100','0 empty','3 empty','1','1 -1 100',
    '1 100 9007199254740992','1 empty 2','1 NaN 300','1 reset empty','1 100 1e3']){
    assert.throws(()=>edit(p,line),/标注/)
    assert.deepEqual(p,before)
  }
})

test('wrong source, changed frame boundaries or moved labels cannot be reused',()=>{
  for(const change of [
    p=>p.index.sha256='b'.repeat(64),p=>p.index.sourceId='v-aaaaaaaaaaaaaaaa',
    p=>p.index.origin='recorded',p=>p.index.durationMs++,p=>p.index.clips[0].endMs--,
    p=>p.index.clips[0].firstFrame++,p=>p.index.clips[1].frameCount--,
    p=>p.index.clips.reverse(),p=>p.index.clips.pop(),p=>p.labels.reverse(),p=>p.labels.pop(),
    p=>p.index.nextDeleteAt='2100-01-01T00:00:00.000Z'
  ]){
    const p=fresh()
    change(p)
    assert.throws(()=>checkProject(p,index),/标注/)
  }
})

test('reject extra labels, leaked metadata, malformed visits and edited policy',()=>{
  for(const change of [
    p=>p.standard='other',p=>p.schema='hawkeye.video.1',p=>p.split='dev',p=>p.index.path='PRIVATE',
    p=>p.index.clips[0].scene='stay',p=>p.labels[0].prediction=true,
    (p,v)=>v.box=[],(p,v)=>v.shouldAlert=false,(p,v)=>v.shouldAlert=1,
    (p,v)=>v.exitMs=4000.5,(p,v)=>v.enterMs=null,p=>p.labels[0].visits={},
    p=>p.labels[0].visits.push(visit(200,300))
  ]){
    const p=fresh()
    edit(p,'1 100 3100')
    change(p,p.labels[0].visits[0])
    assert.throws(()=>checkProject(p,index),/标注/)
  }
})

test('the exact cleanup instant is excluded',()=>{
  const now=Date.parse(index.nextDeleteAt)
  checkProject(fresh(),index,{now:now-1})
  assert.throws(()=>checkProject(fresh(),index,{now}),/清理/)
})
