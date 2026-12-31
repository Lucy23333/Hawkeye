// Read only TEST-CLOCK rows from the disposable delivery test. Compute the
// schedule again in UTC+8 without depending on the machine's local timezone.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {saveRun} from './output.mjs'
import {captureTime,decisionTimes} from '../../web/vision/health.mjs'

function armed(ms){
  const hour=new Date(ms+8*3600000).getUTCHours()
  return hour>=22||hour<6
}

const lines=(await readFile('clock.tsv','utf8')).trim().split('\n')
assert.equal(lines.length,8)
const rows=lines.map(line=>{
  const [id,captured,received,json]=line.split('\t')
  const rule=JSON.parse(json)
  const ageMs=Number(received)-Number(captured)
  const status=armed(Number(received))?'alert':'unarmed'
  const change=armed(Number(received))===armed(Number(captured))?'':status==='alert'?'received_armed':'received_unarmed'
  const clock=ageMs<0?'ahead':ageMs>60000?'late_or_slow':'unverified'
  assert.equal(rule.captured_ms,Number(captured))
  assert.equal(rule.received_ms,Number(received))
  assert.equal(rule.decided_ms,Number(received)+7)
  assert.equal(rule.clock_status,clock)
  assert.equal(rule.status,status)
  assert.equal(rule.window_mismatch??'',change)
  assert.equal(rule.notification.action,status==='alert'?'initial':'none')
  assert.match(captureTime(rule),/按接收时刻/)
  assert.match(decisionTimes(rule),/判定/)
  return {id,capturedMs:rule.captured_ms,receivedMs:rule.received_ms,decidedMs:rule.decided_ms,ageMs,clock,change,status}
})
assert.equal(new Set(rows.map(r=>r.id)).size,rows.length)
const summary={events:rows.length,alerts:rows.filter(r=>r.status==='alert').length,
  differingWindows:rows.filter(r=>r.change).length,lateOrSlow:rows.filter(r=>r.ageMs>60000).length,
  ahead:rows.filter(r=>r.ageMs<0).length}
assert.deepEqual(summary,{events:8,alerts:5,differingWindows:4,lateOrSlow:3,ahead:2})
await saveRun('clock',{go:process.env.HAWKEYE_CLOCK_GO,mysql:process.env.HAWKEYE_CLOCK_MYSQL,
  window:'22:00-06:00',zone:'UTC+08:00',syntheticDecisionGapMs:7},rows,summary)
console.log('Clock database reconciliation PASS',summary)
