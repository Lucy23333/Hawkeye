import assert from 'node:assert/strict'
import test from 'node:test'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {Presence} from '../../web/vision/detection.mjs'
import {zone,dwell,step} from '../offline/lab.mjs'
import {baseline,distribution,samplingSummary} from './baseline.mjs'

test('fixed model, region, confirmation, dwell and reset boundaries',async()=>{
  const model=await readFile(new URL('../../web/vision/yolov8n.onnx',import.meta.url))
  assert.equal(createHash('sha256').update(model).digest('hex'),baseline.modelSHA256)
  const rule=baseline.rule,p=new Presence(true,rule.dwellMs)
  assert.deepEqual(rule.zone,zone)
  assert.equal(rule.dwellMs,dwell)
  assert.equal(baseline.delivery.stepMs,step)
  assert.equal(p.required,rule.hits)
  for(const ms of [0,1000,2000,2999,3000])assert.equal(p.observe(1,ms),ms===3000)
  for(const delta of [0,2500,rule.resetMs-1,rule.resetMs]){
    p.observe(0,3500+delta)
    assert.equal(p.occupied,delta<rule.resetMs)
  }
})

test('nearest rank ignores missing values but keeps genuine zeroes',()=>{
  assert.deepEqual(distribution([null,undefined]),{n:0,p50:null,p95:null})
  assert.deepEqual(distribution([null,0,1]),{n:2,p50:0,p95:1})
  assert.deepEqual(distribution(Array.from({length:20},(_,i)=>20-i)),{n:20,p50:10,p95:19})
  for(const invalid of [-1,NaN,Infinity,'0'])assert.throws(()=>distribution([invalid]),RangeError)
})

test('one window includes idle time, failures and late completions without borrowing neighbouring starts',()=>{
  const row=(t,status)=>({frameMs:t-1,sampleMs:t,detectMs:t+2,resultMs:status==='failed'?null:t+22,status})
  const rows=[row(0,'accepted'),row(100,'stale'),row(300,'interrupted'),row(500,'failed'),
    row(1099,'accepted'),row(1100,'accepted')]
  const s=samplingSummary(rows,100,1100)
  assert.deepEqual(s.statuses,{accepted:1,stale:1,interrupted:1,failed:1})
  assert.equal(s.actualHz,4)
  assert.equal(s.acceptedHz,1)
  assert.equal(s.lastAcceptedMs,1121)
  assert.equal(s.maxIntervalMs,599)
  assert.equal(s.detectorMs.n,3)
  assert.equal(s.modelMs.n,0)
  const empty=samplingSummary([],0,1000)
  assert.equal(empty.actualHz,0)
  assert.equal(empty.lastFrameMs,null)
  assert.equal(empty.intervalMs.n,0)
  assert.throws(()=>samplingSummary([],1,1),RangeError)
})
