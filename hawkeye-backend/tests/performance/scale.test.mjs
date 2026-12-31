import test from 'node:test'
import assert from 'node:assert/strict'
import {summarizeScale,scaleHTML} from './scale-report.mjs'

function samples(){
  const reads=['latest','pending','history','stats']
  const merge=['merge_hit','merge_miss']
  const modes={serial:[...reads,...merge],parallel:[...reads,'refresh'],materialize:['stats'],indexed:merge}
  return Object.entries(modes).flatMap(([mode,names])=>names.flatMap(name=>
    Array.from({length:20},(_,i)=>({mode,name,round:20-i,ns:(20-i)*1e6*(name==='refresh'?2:1)}))))
}

test('scale P95 uses rank 19 and refresh measures the batch independently',()=>{
  const rows=samples()
  const summary=summarizeScale(rows)
  assert.equal(rows.length,280)
  assert.deepEqual(summary['serial.stats'],{n:20,p50:10,p95:19})
  assert.deepEqual(summary['parallel.refresh'],{n:20,p50:20,p95:38})
})

test('scale report rejects gaps, duplicates, bad durations and impossible batches',()=>{
  const rows=samples()
  assert.throws(()=>summarizeScale(rows.slice(1)))
  assert.throws(()=>summarizeScale([...rows,rows[0]]))
  for(const change of [{ns:0},{ns:Infinity},{mode:'other'},{round:21}])
    assert.throws(()=>summarizeScale([{...rows[0],...change},...rows.slice(1)]))
  rows.find(r=>r.name==='refresh').ns=1
  assert.throws(()=>summarizeScale(rows))
})

test('scale comparison keeps compatible series in order and escapes plan text',()=>{
  const plan={commit:'a'.repeat(40),poolBytes:134217728,rows:10000,indexBuildNs:1e6}
  const run={plan,summary:summarizeScale(samples()),plans:{latest:['<script>alert(1)</script>']}}
  const next={...run,plan:{...plan,rows:100000}}
  const html=scaleHTML([run,next])
  assert.match(html,/&lt;script&gt;/)
  assert.doesNotMatch(html,/<script>/)
  assert.throws(()=>scaleHTML([next,run]))
  assert.throws(()=>scaleHTML([run,{...next,plan:{...next.plan,commit:'b'.repeat(40)}}]))
})
