import assert from 'node:assert/strict'
import test from 'node:test'
import {randomUUID} from 'node:crypto'
import {baseline,samplingSummary} from './baseline.mjs'
import {policy} from './health.mjs'
import {checkBatch,rows,verifyHealth,verifySampling,verifyScenario,verifyDelivery} from './regression.mjs'

const commit='a'.repeat(40),batch=randomUUID()
function fixtures(){
  const run=(name,extra={})=>({id:name+'-'+randomUUID(),baseline,trackedChanges:false,commit,regression:batch,
    platform:'darwin',arch:'arm64',cpu:'cpu',release:'os',node:'node',chrome:'chrome',go:'go',mysql:'mysql',...extra})
  return [run('sampling'),run('delivery'),run('clock'),
    ...['normal','fault'].map(kind=>run('health-'+kind,{kind})),
    ...[true,false].map(interruptTest=>run('health-soak',{kind:'soak',interruptTest})),
    ...['normal','ended','hidden','expiry'].map(kind=>run('recovery-'+kind,{kind})),
    ...['normal','abort','reserve','full','held','lost'].map(kind=>run('queue-'+kind,{kind})),
    ...[10000,100000,1000000].map(rows=>run('scale',{rows}))]
}

test('a complete batch requires one revision, environment, baseline and run identifier',()=>{
  const data=fixtures()
  assert.equal(checkBatch(commit,batch,data).size,20)
  for(const change of [{commit:'b'.repeat(40)},{trackedChanges:true},{regression:randomUUID()},
    {chrome:'other'},{baseline:{...baseline,version:'other'}}]){
    assert.throws(()=>checkBatch(commit,batch,[{...data[0],...change},...data.slice(1)]))
  }
})

test('a second stop or small scale run cannot replace the missing case',()=>{
  const data=fixtures()
  assert.throws(()=>checkBatch(commit,batch,data.slice(1)),/missing sampling/)
  data[6].interruptTest=true
  assert.throws(()=>checkBatch(commit,batch,data),/duplicate/)
  assert.throws(()=>checkBatch(commit,batch,[...fixtures().slice(0,-1),data.at(-2)]),/duplicate/)
})

test('fixture CSV keeps blanks and rejects partial or ambiguous records',()=>{
  assert.deepEqual(rows('step,age\nstart,\nend,0\n'),[{step:'start',age:null},{step:'end',age:0}])
  for(const text of ['step,age\nstart,','step,age\nstart\n','step,step\nx,y\n'])assert.throws(()=>rows(text))
})

test('sampling excludes warmup and right boundary and never substitutes target Hz',()=>{
  const data=[],summary=[]
  for(const setting of baseline.sampling.cases){
    const samples=[0,500,1000,1500,7000].map((sampleMs,seq)=>({
      ...setting,tracking:String(setting.tracking),seq,phase:seq<2?'warmup':seq===4?'after':'window',
      sampleMs,frameMs:sampleMs,detectMs:sampleMs,resultMs:sampleMs+1,finishedMs:sampleMs+1,
      modelMs:1,status:'accepted',width:1280,height:720,people:0}))
    data.push(...samples)
    summary.push({...setting,...samplingSummary(samples,1000,7000)})
  }
  verifySampling(data,summary)
  summary[2].actualHz=10
  assert.throws(()=>verifySampling(data,summary))
})

test('delivery validates event identities before aggregating latencies',()=>{
  assert.throws(()=>verifyDelivery(Array.from({length:20},(_,i)=>({visit:i+1,id:2})),{}),/duplicate event id/)
})

test('the unobserved tail of an interrupted run stays unknown',()=>{
  const plan={kind:'soak',policy,slots:6,durationSeconds:60,interruptTest:true}
  const data=[1,2].map(slot=>({slot,reason:'ok',probe:'ok',eventId:slot}))
  const endToEnd={ok:2,down:0,unknown:4,unknownMs:40000}
  verifyHealth(plan,data,{endToEnd})
  assert.throws(()=>verifyHealth(plan,data,{endToEnd:{...endToEnd,unknown:0}}))
  assert.throws(()=>verifyHealth({...plan,interruptTest:false},data,{endToEnd}))
})

test('manual conflict removal is not a confirmed upload',()=>{
  const s={kind:'held',pending:0,enqueued:1,confirmed:0,uploads:1,missed:0,manualDiscards:1,
    duplicateReceipts:0,verifiedOriginals:0,replacementDelayMs:null}
  const data=[{step:'baseline'},{step:'conflict',held:1},{step:'drained'},{step:'stable',queuedBytes:0,...s}]
  verifyScenario('queue-held',data,s)
  assert.throws(()=>verifyScenario('queue-held',data,{...s,confirmed:1}))
})
