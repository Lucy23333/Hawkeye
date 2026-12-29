import assert from 'node:assert/strict'
import test from 'node:test'
import {preview} from '../web/vision/rule-preview.mjs'

test('preview respects line orientation, sample position and finite endpoints',()=>{
  const count=(direction,sample,anchor=[.5,.5])=>{
    const rule={id:'gate',behavior:'cross',line:[.15,.5,.85,.5],direction}
    return preview([rule],sample,anchor,3).hits.length
  }
  for(const [direction,sample,expected] of [
    ['both','north',1],['both','south',1],['negative','north',1],['negative','south',0],
    ['positive','north',0],['positive','south',1],['both','east',0]
  ])assert.equal(count(direction,sample),expected)
  assert.equal(count('both','north',[.9,.5]),0)
  assert.equal(count('both','north',[.15,.5]),0)
})

test('preview includes time zero and the final frame, with a fresh engine per run',()=>{
  const trial=(behavior,sample,hold_ms,min_people=1,people=1)=>{
    const rule={id:'r',behavior,zone:[0,0,1,1],min_people,hold_ms}
    const {frames,hits}=preview([rule],sample,[.5,.5],people)
    assert.equal(frames.length,41)
    assert.ok(frames.every(f=>f.length===people))
    return hits.map(h=>h.frame)
  }
  assert.deepEqual(trial('dwell','stay',0),[1])
  assert.deepEqual(trial('dwell','stay',8000),[32])
  assert.deepEqual(trial('crowd','group',4000,8,7),[])
  assert.deepEqual(trial('crowd','group',4000,8,8),[16])
  assert.deepEqual(trial('loiter','stay',4000),[])
  assert.deepEqual(trial('loiter','loiter',4000),[16])
})
