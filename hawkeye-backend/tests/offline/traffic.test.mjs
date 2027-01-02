import test from 'node:test'
import assert from 'node:assert/strict'
import {plan,profile,report} from './traffic.mjs'

function fixture(){
  let id=0
  const requests=plan().flat().map((step,i)=>{
    const t=i*20
    const r={...step,bytes:1000+step.frame,jpeg:500+step.frame,send:t+3,ack:t+10}
    if(step.type==='retry')return {...r,id,duplicate:true}
    r.encode=t
    r.encoded=t+2
    if(step.type==='preview')return r
    return {...r,id:++id,duplicate:false,sse:t+7,notice:t+8,transactionMs:3,persistMs:2,commitMs:1}
  })
  return {profile:{...profile},requests}
}

test('all four schedules include independent previews and one paired retry at frame 110',()=>{
  const batches=plan()
  assert.deepEqual(batches.map(b=>b.filter(r=>r.type!=='preview').length),[60,60,60,60,32])
  for(const m of 'ABCD'){
    const rows=batches.flat().filter(r=>r.method===m)
    assert.deepEqual(rows.filter(r=>r.type==='preview').map(r=>r.ms),Array.from({length:30},(_,i)=>500*i))
    assert.deepEqual(rows.filter(r=>r.type==='retry').map(r=>r.frame),[110])
    const i=rows.findIndex(r=>r.type==='retry')
    assert.equal(rows[i-1].batch,rows[i].batch)
    assert.equal(rows[i-1].type,'capture')
  }
})

test('first matches alone determine source waits, repeated HTTP does not change scoring',()=>{
  const s=Object.values(report(fixture()).methods)
  assert.deepEqual(s.map(v=>[v.capture.requests,v.score.match,v.score.miss,v.score.duplicates,v.score.outside]),
    [[140,3,0,91,46],[123,3,0,91,29],[4,2,1,2,0],[1,1,2,0,0]])
  assert.deepEqual(s.map(v=>[v.ruleMs.n,v.ruleMs.p95]),[[3,0],[3,0],[2,3000],[1,3000]])
  assert.deepEqual(s.map(v=>v.encodeToNoticeMs.n),[140,123,4,1])
})

test('sum observed bodies once, even when retry overhead differs and JPEG sizes vary',()=>{
  const data=fixture()
  data.requests.findLast(r=>r.type==='retry').bytes+=40
  const {A,D}=report(data).methods
  assert.equal(A.capture.bytes,140*(1000+79.5))
  assert.equal(D.capture.bytes,1110)
  assert.equal(D.preview.bytes,30*(1000+72.5))
  assert.equal(D.totalBytes,D.preview.bytes+1110+1150)
  assert.equal(D.captureSavedVsA,A.capture.bytes-1110)
  assert.equal(D.totalSavedVsA,D.captureSavedVsA-40)
  assert.deepEqual(D.retry.encodeMs,{n:0,p50:null,p95:null})
})

test('SSE may precede or follow the HTTP response, no stage percentiles are added',()=>{
  const data=fixture()
  const captures=data.requests.filter(r=>r.type==='capture'&&r.method==='C')
  captures[0].sse+=5
  captures[0].notice+=5
  captures[1].notice+=4
  const {C}=report(data).methods
  assert.deepEqual(C.encodeToNoticeMs,{n:4,p50:8,p95:13})
  assert.equal(C.capture.ackMs.p95,7)
  assert.equal(C.uploadToSseMs.p95,9)
  assert.equal(C.pageMs.p95,5)
})

function rejects(type,change){
  const data=fixture()
  const row=data.requests.find(r=>r.type===type)
  change(row,data)
  assert.throws(()=>report(data),assert.AssertionError)
}

test('reject missing, swapped or relabelled requests and changed settings',()=>{
  for(const t of ['capture','preview','retry'])rejects(t,(r,d)=>d.requests.splice(d.requests.indexOf(r),1))
  rejects('capture',(r,d)=>d.requests.reverse())
  rejects('capture',r=>r.waitMs=0)
  rejects('capture',r=>r.frame++)
  rejects('preview',(r,d)=>d.profile.previewStepMs++)
})

test('reject duplicate first receipts, mismatched retries and spurious preview events',()=>{
  rejects('capture',r=>r.id++)
  rejects('capture',r=>r.duplicate=true)
  rejects('retry',r=>r.id++)
  rejects('retry',r=>r.duplicate=false)
  rejects('preview',r=>r.id=1)
})

test('reject invalid body measurements or different image sizes for the same frame',()=>{
  for(const v of [null,0,NaN,500,1000.5,Infinity])rejects('preview',r=>r.bytes=v)
  rejects('retry',r=>r.jpeg++)
  rejects('preview',r=>r.jpeg++)
})

test('reject missing or impossible clocks and nested database timings',()=>{
  for(const key of ['send','ack','sse','notice','encoded','encode','transactionMs','commitMs','persistMs'])
    rejects('capture',r=>r[key]=null)
  rejects('capture',r=>r.sse=r.send-1)
  rejects('capture',r=>r.commitMs=4)
  rejects('retry',r=>r.send=0)
})
