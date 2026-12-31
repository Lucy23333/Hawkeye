import test from 'node:test'
import assert from 'node:assert/strict'
import {classify,policy,rates,summarizeHealth} from './health.mjs'
import {report,metrics,health} from './health-report.mjs'

import {elapsed,extraMetrics,soakSlots,soakHTML} from './soak.mjs'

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

const startMs=1800000000000
const soakPlan=slots=>({kind:'soak',monitorVersion:2,startMs,loginMs:startMs-1000,
  slots,durationSeconds:slots*10,policy})
function point(slot){
  const now=startMs+slot*policy.slotMs
  return {slot,plannedMs:now,observedMs:now,lagMs:0,...ready,now,frameMs:now-10,inferenceMs:now-500,
    ...state({}),reason:'ok',eventId:slot,noticeMs:now+40,noticeDelayMs:40,hidden:0,
    rssKiB:1000+slot,windowMs:10000,attempts:20,actualHz:2,accepted:20,failed:0,stale:0,interrupted:0}
}
function csv(columns,rows){
  return [columns.join(','),...rows.map(r=>columns.map(k=>r[k]??'').join(','))].join('\n')+'\n'
}
const allMetrics=metrics.concat(extraMetrics)
const replay=(slots,rows)=>report(soakPlan(slots),csv(health,rows),csv(allMetrics,rows))

test('continuous plan uses whole 10s slots through 26h and does not wait out sleep or clock rollback',()=>{
  for(const [s,n] of [[60,6],[3600,360],[28800,2880],[86400,8640],[93600,9360]])assert.equal(soakSlots(s),n)
  for(const value of ['',0,-1,50,61,93610,'6e1','060','10.0'])assert.throws(()=>soakSlots(value))
  assert.equal(elapsed(30500,500),30500)
  assert.equal(elapsed(-5000,12000),12000)
})

test('one simulated day retains fixed denominators, means, event IDs and counter totals',()=>{
  const rows=Array.from({length:8640},(_,i)=>point(i+1))
  const s=replay(rows.length,rows)
  assert.equal(s.plannedMs,86400000)
  assert.equal(s.endToEnd.ok,8640)
  assert.equal(s.soak.edgeSlots,360)
  assert.deepEqual(s.soak.edges.rssKiB,{first:{n:360,mean:1180.5},last:{n:360,mean:9460.5},delta:8280})
  assert.deepEqual(s.soak.counts.accepted,{n:8640,total:172800})
  assert.deepEqual(s.soak.periods,[{from:1,to:8640,state:'ok',reason:'ok'}])
  assert.match(soakHTML(s),/已写入 8640 \/ 8640/)
})

test('stopped run keeps the original end window empty, even when a metrics row was flushed',()=>{
  const s=report(soakPlan(6),csv(health,[point(1),point(2)])+'3,',csv(allMetrics,[point(1),point(2),point(3)]))
  assert.equal(s.endToEnd.unknownMs,40000)
  assert.equal(s.soak.missing,4)
  assert.deepEqual(s.soak.edges.rssKiB,{first:{n:1,mean:1001},last:{n:0,mean:null},delta:null})
  assert.deepEqual(s.soak.periods.at(-1),{from:3,to:6,state:'unknown',reason:'missing'})
  assert.match(soakHTML(s),/未写入 4 槽/)
  assert.equal(replay(6,[]).soak.counts.attempts.total,null)
})

test('deadline misses, unavailable services and recoveries stay distinct',()=>{
  const late={slot:2,plannedMs:startMs+20000,lagMs:1501,...classify({}),service:'unknown',probe:'unknown',reason:'late'}
  const down={...point(3),service:'down',probe:'unknown',eventId:null,noticeMs:null,noticeDelayMs:null,
    ...state({service:'down',probe:'unknown',missedDelta:null}),missedDelta:null,reason:'service_down',
    windowMs:null,actualHz:null,attempts:null,accepted:null,failed:null,stale:null,interrupted:null}
  const s=replay(6,[point(1),late,down,point(4),point(5),point(6)])
  assert.equal(s.soak.late,1)
  assert.equal(s.soak.missing,0)
  assert.equal(s.endToEnd.downMs,10000)
  assert.equal(s.endToEnd.unknownMs,10000)
  assert.deepEqual(s.soak.periods.map(p=>p.state),['ok','unknown','down','ok'])
  assert.equal(s.soak.counts.attempts.n,4)
  assert.throws(()=>replay(6,[point(1),late,point(3)]))
})

test('reject fabricated uptime, repeated probes, incorrect plans and rate drift',()=>{
  for(const patch of [{held:1},{pending:-1},{slot:3},{eventId:1},{failed:-1},{actualHz:null},{plannedMs:1},{lagMs:1501},{actualHz:3},
    {frameMs:null},{noticeDelayMs:3001},{pending:1},{service:'down'}])
    assert.throws(()=>replay(6,[point(1),{...point(2),...patch}]))
  assert.throws(()=>report({...soakPlan(6),durationSeconds:80},csv(health,[]),csv(allMetrics,[])))
})
