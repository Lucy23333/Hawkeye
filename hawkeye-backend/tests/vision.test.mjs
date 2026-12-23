import test from 'node:test'
import assert from 'node:assert/strict'
import {Presence,people} from '../web/vision/detection.mjs'

test('two detections open one event until five seconds of empty frames',()=>{
  const p = new Presence()
  const events = [0,1,0,1,2,1,0,0,1,1,...Array(11).fill(0),1,1]
    .flatMap((count,i)=>p.observe(count,i*500)?[i]:[])
  assert.deepEqual(events,[4,22])
})

test('suspension and camera stalls cannot confirm entry or exit',()=>{
  const p = new Presence()
  p.observe(1,0)
  p.interrupt()
  assert.equal(p.observe(1,100),false)
  assert.equal(p.observe(1,4100),false)
  assert.equal(p.observe(1,4600),true)
  p.observe(0,5000)
  p.observe(0,15000)
  p.interrupt()
  p.observe(1,15500)
  assert.equal(p.observe(1,16000),false)
})

test('reject competing classes and weak boxes, suppress duplicate boxes',()=>{
  const n = 5, data = new Float32Array(84*n)
  data.set([100,101,270,390,490,100,100,100,100,100])
  data.fill(80,2*n,4*n)
  data.set([0.8,0.9,0.7,0.49,0.8],4*n)
  data[6*n+4]=0.95
  assert.deepEqual(people({data,dims:[1,84,n]}).map(x=>x.x),[61,230])
  assert.throws(()=>people({data,dims:[1,n,84]}))
})
