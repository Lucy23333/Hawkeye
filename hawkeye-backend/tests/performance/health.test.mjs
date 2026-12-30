import test from 'node:test'
import assert from 'node:assert/strict'
import {classify,policy,rates,summarizeHealth} from './health.mjs'
import {report,metrics,health} from './health-report.mjs'

const ready={mode:'active',now:10000,frameMs:7000,inferenceMs:2001,pending:0,missedDelta:0,service:'ok',probe:'ok'}
const state=changes=>classify({...ready,...changes})

test('fresh local frames, inference and delivery are independent signals',()=>{
  assert.equal(state({}).endToEnd,'ok')
  assert.equal(state({frameMs:6999}).capture,'down')
  assert.equal(state({inferenceMs:2000}).inference,'down')
  assert.equal(state({mode:'degraded'}).capture,'ok')
  assert.equal(state({mode:'degraded'}).inference,'down')
  assert.equal(state({mode:'idle',lastFrameMs:9999}).capture,'down')
  assert.equal(state({service:'down'}).capture,'ok')
  for(const issue of [{pending:1},{missedDelta:1},{probe:'down'},{service:'down'},{mode:'paused'}])
    assert.equal(state(issue).endToEnd,'down')
  for(const issue of [{mode:'other'},{frameMs:10001},{inferenceMs:null},{mode:'starting'},{pending:null},{probe:'unknown'}])
    assert.equal(state(issue).endToEnd,'unknown')
  assert.equal(classify({}).endToEnd,'unknown')
})

test('missing and late slots remain unknown, including an interrupted tail',()=>{
  const rows=[{slot:1,...state({}),service:'ok',probe:'ok',reason:'ok',lastInferenceMs:2001,eventId:7},
    {slot:2,...state({mode:'idle'}),reason:'idle'},{slot:4,reason:'late'}]
  const s=summarizeHealth(rows,5)
  assert.deepEqual(s.capture,{ok:1,down:1,unknown:3,okFraction:.2,downMs:10000,unknownMs:30000})
  assert.equal(s.lastInferenceMs,2001)
  assert.equal(s.eventId,7)
  assert.deepEqual(s.gaps.map(r=>r.slot),[2,3,4,5])
  assert.equal(summarizeHealth([],8640).endToEnd.unknownMs,24*3600*1000)
  assert.throws(()=>summarizeHealth([...rows,rows[0]],5))
  assert.throws(()=>summarizeHealth(rows,3))
  assert.throws(()=>summarizeHealth([],0))
})

test('no rate across a gap, counter reset or nonpositive duration',()=>{
  const a={elapsedMs:1000,missed:1,attempts:2,accepted:2,failed:0,stale:0,interrupted:0}
  const b={...a,elapsedMs:1000+policy.slotMs,attempts:22,accepted:21,failed:1}
  assert.equal(rates(a,b).actualHz,2)
  assert.equal(rates(a,b).failed,1)
  assert.equal(rates(a,b).missedDelta,0)
  assert.equal(rates(a,{...b,missed:3}).missedDelta,2)
  for(const previous of [null,b,{...a,attempts:23}])assert.deepEqual(rates(previous,b),{})
})

test('recover flushed pairs only and reject mismatched samples',()=>{
  const plan={slots:3,kind:'fault',policy}
  const first={slot:1,observedMs:10100,reason:'ok',capture:'ok',rssKiB:123,missed:0}
  const csv=(columns,row)=>columns.join(',')+'\n'+columns.map(k=>row[k]??'').join(',')+'\n'
  const partial=report(plan,csv(health,first)+'2,20100',csv(metrics,first))
  assert.equal(partial.capture.ok,1)
  assert.equal(partial.capture.unknown,2)
  assert.deepEqual(partial.rssKiB,{n:1,min:123,max:123})
  assert.equal(partial.missed,0)
  assert.equal(partial.modelMs.min,null)
  assert.throws(()=>report(plan,csv(health,first),csv(metrics,{...first,slot:2})))
})
