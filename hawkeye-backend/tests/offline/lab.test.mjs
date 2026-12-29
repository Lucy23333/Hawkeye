import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {samples,actors,analyze,prepare,addWindow,project,restore,csv,settings} from './lab.mjs'

test('two locked cohorts, separate actor and detector timelines',()=>{
  for(const batch of ['dev','eval']){
    const clips=samples(batch)
    assert.equal(clips.length,50)
    assert.equal(createHash('sha256').update(JSON.stringify(clips)).digest('hex'),settings.hash[batch])
    assert.equal(new Set(clips.map(c=>c.id)).size,50)
  }
  const clips=samples('eval')
  assert.equal(actors(clips[6].id,5).length,0)
  assert.equal(clips[6].frames[5].length,1)
  assert.equal(actors(clips[33].id,6).length,1)
  assert.equal(clips[33].frames[6].length,0)
  assert.throws(()=>samples('other'))
})
test('closed intervals are ordered, cannot overlap or escape the clip',()=>{
  const labels=[[9,14]]
  assert.deepEqual(addWindow(labels,0,8),[[0,8],[9,14]])
  assert.deepEqual(addWindow([],39,39),[[39,39]])
  for(const [a,b] of [[-1,2],[14,20],[0,9],[7,6],[20,40],[0,1.2],['1',2],[NaN,9]])
    assert.throws(()=>addWindow(labels,a,b))
  assert.deepEqual(labels,[[9,14]])
})
test('fixed eval counts and exceptions, replay never consumes ground truth',()=>{
  const run=analyze(prepare('eval',3000))
  assert.deepEqual([run.summary.D.match,run.summary.D.miss,run.summary.D.outside,run.summary.D.duplicates],[27,3,1,0])
  assert.deepEqual(run.summary.D.waitMs,[3000,3000])
  assert.deepEqual(run.rows.filter(r=>r.stats.D.miss||r.stats.D.outside).map(r=>r.id),
    ['eval-empty-07','eval-stay-04','eval-return-05','eval-return-10'])
  const slow=analyze(prepare('dev',5000))
  const fast=analyze(prepare('dev',1000))
  assert.notEqual(slow.summary.D.total,fast.summary.D.total)
  assert.deepEqual(slow.summary.A,fast.summary.A)
  assert.throws(()=>prepare('dev',-1))
})
test('unlabelled clips never join manual scores, explicit negatives count',()=>{
  const clips=prepare('eval',3000)
  const run=analyze(clips,{'eval-empty-07':[],'dev-stay-01':[[0,39]]})
  assert.equal(run.rows.length,1)
  assert.equal(run.summary.D.recall,null)
  assert.equal(run.summary.D.outside,1)
  assert.equal(analyze(clips,{}).summary.D.precision,null)
  assert.equal(analyze(clips,{'eval-empty-07':[[7,10]]}).summary.D.match,1)
  assert.equal(analyze(clips).summary.D.match,27)
  const lines=csv(run).trim().split('\r\n')
  assert.equal(lines.length,9)
  assert.ok(lines.at(-1).includes('eval-empty-07'))
  assert.match(lines.at(-1),/manual/)
})
test('project round trip, reject incompatible or malformed files as a whole',()=>{
  const labels={'dev-return-02':[[0,8],[20,39]],'eval-empty-01':[]}
  const data=project(labels,2000)
  assert.deepEqual(restore(JSON.stringify(data)),data)
  for(const input of [{...data,schema:'old'},{...data,dwellMs:1001},{...data,hash:{}},
    {...data,labels:null},{...data,labels:[]},{...data,labels:{other:[]}},
    ...[null,[[]],[[1,2,3]],[[8,9],[9,12]],[[0,40]]].map(w=>({...data,labels:{...labels,'dev-stay-01':w}}))])
    assert.throws(()=>restore(JSON.stringify(input)))
  assert.throws(()=>restore('{'))
})
