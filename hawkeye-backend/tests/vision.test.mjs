import test from 'node:test'
import assert from 'node:assert/strict'
import {Presence,people,restMs,inZone} from '../web/vision/detection.mjs'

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

test('strict mode rejects short hits, stalls and interrupted empty periods',()=>{
  const p = new Presence(true)
  const observations = [
    [1,0],[1,1000],[0,2000],[1,3000],[1,4000],
    [1,8000],[1,9000],[1,10000],[1,11000],
    [0,12000],[0,14000],[0,18000],[1,19000],[1,20000],[1,21000],
    [0,22000],[0,24000],[0,26000],[0,27000],[1,28000],[1,29000],[1,30000]
  ]
  assert.deepEqual(observations.flatMap(([n,t])=>p.observe(n,t)?[t]:[]),[10000,30000])
})

test('eco slows sampling and leaves room to recover from long frames',()=>{
  assert.equal(restMs(100,false),400)
  assert.equal(restMs(100,true),900)
  assert.equal(restMs(600,true),1200)
  assert.equal(restMs(1000,true),1400)
  assert.equal(restMs(2700,true),50)
})

test('the foot point uses video coordinates in both portrait and landscape',()=>{
  const area = {left:0.25,right:0.75,top:0.5,bottom:1}
  const box = (x,y)=>({x:x-20,y:y-50,w:40,h:50})
  assert.equal(inZone(box(160,320),area,0,140),true)
  assert.equal(inZone(box(159,320),area,0,140),false)
  assert.equal(inZone(box(320,319),area,0,140),false)
  assert.equal(inZone(box(320,460),area,0,140),true)
  assert.equal(inZone(box(320,540),area,0,140),true) // partly visible at the bottom
  assert.equal(inZone(box(320,560),area,0,140),false) // entirely in padding
  assert.equal(inZone(box(229,480),area,140,0),false)
  assert.equal(inZone(box(410,480),area,140,0),true)
  assert.equal(inZone(box(411,480),area,140,0),false)
  assert.equal(inZone(box(10,100),null,0,0),true)
})

test('dwell needs uninterrupted positive samples and the configured confirmations',()=>{
  const p = new Presence(true,3000)
  for(const t of [0,1000,2000]) assert.equal(p.observe(1,t),false)
  p.interrupt()
  assert.equal(p.observe(1,3000),false)
  assert.equal(p.observe(1,7000),false)
  assert.equal(p.observe(1,9000),false)
  assert.equal(p.observe(1,9999),false)
  assert.equal(p.observe(2,10000),true)
  const slow = new Presence(true,3000)
  assert.equal(slow.observe(1,0),false)
  assert.equal(slow.observe(1,3000),false)
  assert.equal(slow.observe(1,4000),true)
})

test('outside pass ignored, brief entry resets dwell, re-entry needs five clear seconds',()=>{
  const p = new Presence(false,3000)
  const area = {left:0.5,right:1,top:0,bottom:1}
  const person = x=>({x,y:250,w:40,h:120})
  const events = [...'000011101111111000011110000001111'].flatMap((pos,i)=>{
    const boxes=[person(20),person(pos==='1'?420:180)]
    const count=boxes.filter(b=>inZone(b,area,0,80)).length
    return p.observe(count,i*1000)?[[i,count]]:[]
  })
  assert.deepEqual(events,[[11,1],[32,1]])
})

test('24 simulated hours: one event per visit, no accumulation while occupied',()=>{
  for (const eco of [false,true]) {
    const p = new Presence(true)
    let events=0, samples=0
    for (let time=0;time<86400000;time+=100+restMs(100,eco)) {
      // Each minute starts with a two-sample false positive, then a long visit.
      const phase = time % 60000
      if (p.observe(phase < (eco?2000:1000) || (phase>=10000 && phase<50000),time)) {
        assert.ok(phase>=10000 && phase<13000)
        events++
      }
      samples++
    }
    assert.equal(samples,eco?86400:172800)
    assert.equal(events,1440)
  }
})

import {queueName, receiptAction, nextAttempt, admission, capacity, selectPending} from '../web/vision/outbox.mjs'
import {cameraMode} from '../web/vision/health.mjs'

test('queue keys isolate accounts and devices while reusing existing phone data',()=>{
  assert.notEqual(queueName('a','b-c'),queueName('a-b','c'))
  assert.notEqual(queueName('a','cam'),queueName('b','cam'))
  assert.notEqual(queueName('a','cam'),queueName('a','CAM'))
  assert.equal(queueName(null,'MOB-A'),'hawkeye-MOB-A')
  assert.throws(()=>queueName('', 'web'))
})

test('only a verified receipt acknowledges an ordinary capture',()=>{
  const ack={id:7,request_id:'abc',rule:{status:'alert'}}
  const check=(status,body)=>receiptAction(status,body,'abc',false)
  assert.equal(check(200,ack),'saved')
  assert.equal(check(200,{...ack,duplicate:true}),'saved')
  assert.equal(check(200,{...ack,id:0}),'hold')
  assert.equal(check(200,{...ack,request_id:'def'}),'hold')
  assert.equal(check(200,{id:7,rule:ack.rule}),'hold')
  assert.equal(receiptAction(200,{id:7,rule:ack.rule},'abc',true),'saved')
  for(const code of [401,403])assert.equal(check(code),'pause')
  for(const code of [400,409,410,413,415])assert.equal(check(code),'hold')
  for(const code of [0,408,429,500,503])assert.equal(check(code),'retry')
})

test('held, expired or backing off captures do not block the following record',()=>{
  const now=capacity.ttl+1
  const items=[{key:'a',captured:1},{key:'b',blocked:'409',captured:now},
    {key:'c',next:now+1000,captured:now},{key:'d',captured:now}]
  assert.equal(selectPending(items,now).ready.key,'d')
  assert.equal(selectPending([{captured:now,next:now-1},...items],now).ready.key,'d')
  assert.equal(selectPending(items.slice(0,3),now).wait,1000)
  assert.equal(selectPending(items.slice(0,3),now).held,2)
  assert.ok(nextAttempt(100,0)>=1000 && nextAttempt(100,0)<=60000)
  assert.ok(nextAttempt(0,60)>=60000)
})

test('admission rejects full queue, byte cap and storage reserve before enqueue',()=>{
  assert.equal(admission(0,0,100),null)
  assert.match(admission(capacity.count,0,100),/已满/)
  assert.match(admission(2,capacity.bytes,100),/已满/)
  assert.match(admission(0,0,100,capacity.reserve),/不足/)
})

test('camera health distinguishes stalled frames, inference failure and idle',()=>{
  const run={lastResult:9000}
  assert.equal(cameraMode(null,false,true,true,9000,10000),'idle')
  assert.equal(cameraMode(run,false,true,true,9000,10000),'active')
  assert.equal(cameraMode(run,true,true,true,9000,10000),'paused')
  assert.equal(cameraMode(run,false,true,true,1000,10000),'stalled')
  assert.equal(cameraMode(run,false,false,true,9000,10000),'manual')
  assert.equal(cameraMode({...run,failed:true},false,true,true,9000,10000),'degraded')
})

test('live frames with no recent inference differ from a frozen camera and a failed model',()=>{
  const run={lastResult:2000}
  const resumed={...run,waitingSince:7000}
  assert.equal(cameraMode(resumed,false,true,true,2000,10000),'starting')
  assert.equal(cameraMode(resumed,false,true,true,2000,10001),'stalled')
  assert.equal(cameraMode(run,false,true,true,9900,9999),'active')
  assert.equal(cameraMode(run,false,true,true,9900,10000),'inference_stale')
  assert.equal(cameraMode(run,false,true,true,7000,10001),'stalled')
  assert.equal(cameraMode(run,true,true,true,7000,10001),'paused')
  assert.equal(cameraMode({...run,failed:true},false,true,true,9900,10000),'degraded')
  assert.equal(cameraMode({...run,lastResult:0,loading:true},false,true,true,9900,10000),'starting')
  assert.equal(cameraMode({...run,lastResult:0,readyAt:9500},false,true,true,9900,10000),'starting')
  assert.equal(cameraMode({...run,lastResult:0,readyAt:2000},false,true,true,9900,10000),'inference_stale')
  assert.equal(cameraMode({...run,lastResult:10003},false,true,true,10002,10004),'active')
})

test('server heartbeat remains authoritative when the desk clock is ahead',async()=>{
  const {deviceHealth}=await import('../web/vision/health.mjs')
  const report={heartbeat_ms:Date.now()-300000,queue_length:2,oldest_ms:1000}
  for(const [state,label] of Object.entries({starting:'启动中',active:'正在识别',stalled:'画面中断',
    inference_stale:'推理中断',degraded:'推理失败',paused:'后台暂停',offline:'心跳中断'})){
    const text=deviceHealth({...report,state})
    assert.ok(text.startsWith(label),text)
    assert.match(text,/本机待传 2 张 · 最早/)
  }
})

import {footPoint,observation,ruleSummary} from '../web/vision/incident.mjs'
test('browser evidence removes detector padding and never invents a prior track',()=>{
 const pt=footPoint({x:280,y:200,w:80,h:120},0,80)
 assert.deepEqual(pt,{x:.5,y:.5})
 assert.deepEqual(footPoint({x:290,y:440,w:60,h:100},140,0),{x:.5,y:.8438})
 const episode='b'.repeat(32)
 assert.deepEqual(JSON.parse(observation(episode,[pt])),{episode_id:episode,model:'yolov8n-web-v1',points:[pt]})
 assert.equal(JSON.parse(observation(episode,Array(65).fill(pt))).points,undefined)
 assert.match(ruleSummary({source:'manual',people:null}),/人数未知/)
 assert.match(ruleSummary({source:'detector',people:0}),/0 人/)
})
