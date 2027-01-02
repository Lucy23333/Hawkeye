// Replay determines sends. Reconstruct the entire plan when reading measurements,
// so a missing capture or preview cannot masquerade as a saving.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {baseline,distribution} from '../performance/baseline.mjs'
import {example,exampleSamples} from './replay-example.mjs'

const {width,height,previewQuality,captureQuality}=baseline.delivery
export const profile={version:'traffic-1',width,height,previewQuality,captureQuality,
  previewStepMs:500,retryFrame:110,uploadLimit:60,pauseMs:61000}

export function plan(){
  const replay=example(),samples=exampleSamples()
  const batches=[[]]
  let n=0
  for(const method of 'ABCD'){
    const alarms=new Map()
    for(const clip of replay.clips){
      for(const event of clip.methods[method].events){
        alarms.set(event.frame,{clip:clip.id,kind:event.kind,early:event.early,
          waitMs:event.kind==='match'?event.ms-clip.visits[event.visit].enterMs:null})
      }
    }
    assert.ok(alarms.has(profile.retryFrame))
    for(const {frame,ms} of samples){
      const alarm=alarms.get(frame)
      const retry=frame===profile.retryFrame
      const cost=Number(!!alarm)+Number(retry)
      // Never separate an idempotent retry from the original.
      if(n+cost>profile.uploadLimit){batches.push([]);n=0}
      n+=cost
      const key={batch:batches.length,method,frame,ms}
      const group=batches.at(-1)
      if(ms%profile.previewStepMs===0)group.push({...key,type:'preview'})
      if(alarm)group.push({...key,type:'capture',...alarm})
      if(retry)group.push({...key,type:'retry'})
    }
  }
  return batches
}

function check(rows){
  const expected=plan().flat()
  assert.equal(rows.length,expected.length)
  const ids=new Set(),sizes=new Map()
  for(const [i,r] of rows.entries()){
    for(const [key,v] of Object.entries(expected[i]))assert.equal(r[key],v,'request '+i+' '+key)
    assert.ok(Number.isSafeInteger(r.bytes)&&Number.isSafeInteger(r.jpeg)&&r.bytes>r.jpeg&&r.jpeg>0)
    const sizeKey=r.type+'-'+r.frame
    if(sizes.has(sizeKey))assert.equal(r.jpeg,sizes.get(sizeKey))
    sizes.set(sizeKey,r.jpeg)
    assert.ok(Number.isFinite(r.send)&&Number.isFinite(r.ack)&&r.ack>=r.send&&r.send>=0)
    const prev=rows[i-1]
    if(prev&&r.batch===prev.batch){
      const start=r.type==='retry'?r.send:r.encode
      assert.ok(start>=prev.ack&&start>=(prev.notice??0))
    }
    if(r.type==='retry'){
      const first=rows[i-1]
      assert.equal(r.id,first.id)
      assert.equal(r.jpeg,first.jpeg)
      assert.equal(r.duplicate,true)
      assert.ok(r.encode===undefined&&r.encoded===undefined&&r.notice===undefined)
      continue
    }
    assert.ok(Number.isFinite(r.encode)&&r.send>=r.encode&&r.encode>=0)
    assert.ok(Number.isFinite(r.encoded)&&r.encoded>=r.encode&&r.encoded<=r.send)
    if(r.type==='preview'){
      assert.ok(r.id===undefined&&r.notice===undefined)
      continue
    }
    assert.ok(Number.isSafeInteger(r.id)&&r.id>0&&!ids.has(r.id))
    ids.add(r.id)
    assert.equal(r.duplicate,false)
    assert.ok(Number.isFinite(r.sse)&&Number.isFinite(r.notice)&&r.send<=r.sse&&r.sse<=r.notice)
    const timings=[r.transactionMs,r.persistMs,r.commitMs]
    assert.ok(timings.every(Number.isFinite)&&r.transactionMs>=r.persistMs&&r.persistMs>=r.commitMs&&r.commitMs>=0)
  }
}

const sum=(rows,key)=>rows.reduce((n,r)=>n+r[key],0)
function channel(rows){
  return {requests:rows.length,bytes:sum(rows,'bytes'),jpeg:sum(rows,'jpeg'),
    encodeMs:distribution(rows.map(r=>r.type==='retry'?null:r.encoded-r.encode)),
    ackMs:distribution(rows.map(r=>r.ack-r.send))}
}

export function report(data){
  assert.deepEqual(data.profile,profile)
  check(data.requests)
  const replay=example(),methods={}
  for(const method of 'ABCD'){
    const rows=data.requests.filter(r=>r.method===method)
    const group=type=>rows.filter(r=>r.type===type)
    const captures=group('capture')
    const preview=channel(group('preview')),capture=channel(captures),retry=channel(group('retry'))
    const totalBytes=preview.bytes+capture.bytes+retry.bytes
    const timings=fn=>distribution(captures.map(fn))
    const {waitMs,...score}=replay.summary[method]
    const ruleMs=timings(r=>r.waitMs)
    assert.deepEqual([ruleMs.p50,ruleMs.p95],waitMs)
    assert.equal(ruleMs.n,score.match)
    methods[method]={score,preview,capture,retry,totalBytes,ruleMs,
      transactionMs:timings(r=>r.transactionMs),persistMs:timings(r=>r.persistMs),commitMs:timings(r=>r.commitMs),
      uploadToSseMs:timings(r=>r.sse-r.send),pageMs:timings(r=>r.notice-r.sse),
      encodeToNoticeMs:timings(r=>r.notice-r.encode),
      captureSavedVsA:(methods.A?.capture.bytes??capture.bytes)-capture.bytes,
      totalSavedVsA:(methods.A?.totalBytes??totalBytes)-totalBytes}
  }
  return {schema:'hawkeye.traffic.1',origin:replay.origin,input:replay.input,profile,
    rules:replay.rules,zone:replay.zone,methods,unmeasured:['inference','cloud','wire','entryToNotice']}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  if(process.argv.length!==3)throw Error('Usage: node tests/offline/traffic.mjs requests.json')
  console.log(JSON.stringify(report(JSON.parse(readFileSync(process.argv[2],'utf8'))),null,2))
}
