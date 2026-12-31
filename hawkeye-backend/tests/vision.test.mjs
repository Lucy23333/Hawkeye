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
  assert.deepEqual(people({data,dims:[1,84,n]},.2).map(x=>x.x),[61,230,350])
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

import {pressure, queueName, receiptAction, nextAttempt, admission, capacity, selectPending} from '../web/vision/outbox.mjs'
import {cameraMode,captureTime,decisionTimes} from '../web/vision/health.mjs'

test('review uses stored timing evidence without inventing times for older decisions',()=>{
  const received_ms=Date.parse('2026-12-31T06:00:00+08:00')
  const legacy={captured_ms:received_ms-1,received_ms}
  assert.equal(decisionTimes(legacy),'')
  const rule={...legacy,time_basis:'received_ms',decided_ms:received_ms+7,window_mismatch:'received_unarmed'}
  assert.match(decisionTimes(rule),/05:59:59\.999.*06:00:00\.000.*06:00:00\.007.*接收时未布防/)
  assert.match(decisionTimes({...rule,window_mismatch:'received_armed'}),/接收时已布防/)
  assert.match(decisionTimes({time_basis:'received_ms',received_ms}),/设备上报 未提供/)
  assert.match(captureTime({...legacy,delayed:true}),/疑似补传或慢钟/)
  assert.match(captureTime({...legacy,clock_skew:true}),/设备时间超前/)
})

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
    inference_stale:'推理中断',degraded:'自动识别不可用',paused:'后台暂停',offline:'心跳中断'})){
    const text=deviceHealth({...report,state})
    assert.ok(text.startsWith(label),text)
    assert.match(text,/本机待传 2 张 · 最早/)
  }
})

import {footPoint,observation,ruleSummary,sampleGaps} from '../web/vision/incident.mjs'

test('review flags elapsed time beyond prediction, independent of frame numbering',()=>{
 const samples=Object.freeze([0,1100,2201,5201,5202].map((ms,i)=>Object.freeze({ms,seq:10+i*4})))
 const summary=samples=>ruleSummary({observation:{track:{track_id:8,samples}}})
 assert.deepEqual(sampleGaps(samples.slice(0,2)),[])
 assert.doesNotMatch(summary(samples.slice(0,2)),/长间隔/)
 assert.deepEqual(sampleGaps(samples),[2,3])
 assert.equal(summary(samples),'目标 #8 · 采样跨度 5.202 秒 · 长间隔 2 处')
 assert.equal(summary(samples.slice(1,3)),'目标 #8 · 采样跨度 1.101 秒 · 长间隔 1 处')
})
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

import {Tracker,originalBox} from '../web/vision/tracking.mjs'
import {LocalDetector} from '../web/vision/inference.mjs'

const person=(x,score=.9)=>({x:x-35,y:100,w:70,h:180,score})
function sample(tracker,ms,...boxes){
  return tracker.observe({seq:(tracker.seq||0)+1,ms,width:640,height:640,boxes})
}

test('same time axis: overlapping visits have independent dwell at 1, 2, 5 and 10 Hz',()=>{
  for(const hz of [1,2,5,10]){
    const tracker=new Tracker({dwellMs:3000}),baseline=new Presence(false,3000)
    const grouped=[],individual=[]
    for(let ms=0;ms<=8000;ms+=1000/hz){
      const boxes=[]
      if(ms<5000)boxes.push(person(100))
      if(ms>=2000)boxes.push(person(480))
      if(baseline.observe(boxes.length,ms))grouped.push(ms)
      const {alerts}=sample(tracker,ms,...boxes)
      for(const a of alerts){
        individual.push([a.track_id,ms])
        assert.equal(a.samples.length,3*hz+1)
        assert.equal(a.samples.at(-1).ms-a.samples[0].ms,3000)
        assert.equal(a.samples[1].ms-a.samples[0].ms,1000/hz)
      }
    }
    assert.deepEqual(grouped,[3000])
    assert.deepEqual(individual,[[1,3000],[2,5000]])
  }
})

test('crossing, one missed box and reversed detector order keep both numbers',()=>{
  const t=new Tracker()
  let triggers=0
  for(let i=0;i<=8;i++){
    const a=person(120+50*i),b=person(520-50*i)
    const boxes=i===4?[a]:i%2?[b,a]:[a,b]
    const {visible,alerts,lost}=sample(t,500*i,...boxes)
    assert.deepEqual(visible.map(v=>v.id),i===4?[]:i%2?[2,1]:[1,2])
    assert.deepEqual(lost,i===4?[1,2]:[])
    triggers+=alerts.length
  }
  assert.equal(triggers,2)
})

test('weak matches cannot start, count, confirm or carry dwell across a miss',()=>{
  const t=new Tracker({strict:true,dwellMs:1000})
  assert.equal(sample(t,0,person(90,.4)).visible.length,0)
  sample(t,500,person(90))
  sample(t,1000,person(120))
  assert.deepEqual(sample(t,1500,person(150,.4)).lost,[1])
  for(const ms of [2000,2500])assert.equal(sample(t,ms,person(180)).alerts.length,0)
  const alert=sample(t,3000,person(180)).alerts[0]
  assert.equal(alert.track_id,1)
  assert.deepEqual(alert.samples.map(s=>s.ms),[2000,2500,3000])
})

test('suspension is not an exit; real misses permit re-entry and a new ID',()=>{
  const t=new Tracker()
  sample(t,0,person(100))
  assert.equal(sample(t,500,person(100)).alerts.length,1)
  sample(t,1000)
  const resumed=sample(t,9000,person(100))
  assert.deepEqual(resumed.departed,[])
  assert.equal(resumed.visible[0].id,1)
  assert.deepEqual(resumed.alerts,[])
  for(const ms of [9500,10000,10500])assert.deepEqual(sample(t,ms).departed,[])
  assert.deepEqual(sample(t,11000).departed,[1])
  sample(t,11500,person(100))
  t.interrupt()
  assert.equal(sample(t,12000,person(100)).alerts.length,0)
  assert.equal(sample(t,12500,person(100)).alerts[0].track_id,2)
  assert.throws(()=>sample(t,12500))
  assert.throws(()=>t.observe({seq:1,ms:13000,width:640,height:640,boxes:[]}))
})

test('clip padding, isolate zones and reset on resolution change',()=>{
  assert.deepEqual(originalBox({x:160,y:0,w:320,h:320,score:.75},0,140),{box:[.25,0,.75,.5],score:.75})
  assert.deepEqual(originalBox({x:140,y:320,w:180,h:320,score:.75},140,0).box,[0,.5,.5,1])
  assert.equal(originalBox(person(80),140,0),undefined)
  const t=new Tracker({zone:{left:.5,top:0,right:1,bottom:1}})
  assert.equal(sample(t,0,person(100),person(450)).visible.length,1)
  const row=t.observe({seq:2,ms:500,width:720,height:1280,dx:140,dy:0,boxes:[person(450)]})
  assert.equal(row.visible[0].id,2)
  assert.equal(row.alerts.length,0)
})

test('simultaneous targets keep distinct evidence, bounded even at maximum dwell',()=>{
  const t=new Tracker({dwellMs:10000})
  const boxes=Array.from({length:40},(_,i)=>person(40+i*14))
  let result
  for(let i=0;i<=100;i++)result=sample(t,i*100,...boxes)
  assert.equal(t.tracks.length,32)
  assert.equal(result.alerts.length,32)
  assert.equal(result.points.length,40)
  assert.ok(result.overflow)
  for(const [i,alert] of result.alerts.entries()){
    assert.equal(alert.point_index,i)
    assert.equal(alert.track_id,i+1)
    assert.ok(observation('a'.repeat(32),result.points,{...alert,session_id:'b'.repeat(32)}).length<16384)
  }
})

test('a stalled local detector has no backlog and never accepts a late result',async()=>{
  const worker={postMessage(){},terminate(){this.stopped=true}}
  const d=new LocalDetector(worker)
  const ready=d.start()
  worker.onmessage({data:{ready:true}})
  await ready
  const first=d.detect(new ArrayBuffer(1),25)
  await assert.rejects(d.detect(new ArrayBuffer(1)),/忙/)
  await assert.rejects(first,/超时/)
  assert.ok(worker.stopped)
  worker.onmessage({data:{boxes:[person(100)]}})
  await assert.rejects(d.detect(new ArrayBuffer(1)),/未就绪/)
})

import {Behavior} from '../web/vision/behavior.mjs'
const version='c'.repeat(64),zone=[0,0,1,1]
const monitor=(...rules)=>new Tracker({behavior:new Behavior({version,rules})})
const gate={id:'gate',behavior:'cross',line:[.5,.2,.5,.8],direction:'both'}

test('same eight returns at 1, 2, 5 and 10 Hz preserve direction and loiter timing',()=>{
  for(const hz of [1,2,5,10]){
    const t=monitor(gate,{...gate,id:'wrong',direction:'negative'},
      {id:'walk',behavior:'loiter',zone,hold_ms:4000})
    const hits={gate:[],wrong:[],walk:[]}
    for(let i=0;i<=8*hz;i++){
      const ms=i*1000/hz,x=280+80*(1-Math.abs(i/hz%2-1))
      const {visible,events}=sample(t,ms,person(x))
      assert.deepEqual(visible.map(v=>v.id),[1],hz+' Hz at '+ms)
      for(const {behavior} of events)for(const id of behavior.ids)hits[id].push(ms)
    }
    const crossings=Array.from({length:8},(_,i)=>1000*i+Math.ceil(.62*hz)*1000/hz)
    assert.deepEqual(hits,{gate:crossings,wrong:crossings.filter((_,i)=>i%2===0),walk:[4000]})
  }
})

test('return matching does not bridge uncertain, distant or interrupted detections',()=>{
  for(const extra of [person(550),person(550,.3),null]){
    const t=monitor(gate)
    sample(t,0,person(280))
    sample(t,1000,person(360))
    const result=extra?sample(t,2000,person(280),extra):sample(t,2000,person(310))
    assert.notEqual(result.visible[0].id,1)
    assert.deepEqual(result.events,[])
  }
  for(const gap of [1501,3001]){
    const t=monitor(gate)
    sample(t,0,person(280))
    sample(t,1000,person(360))
    assert.deepEqual(sample(t,1000+gap,person(280)).events,[])
  }
})

test('dwell, crowd recovery and negative controls use elapsed time at all camera rates',()=>{
  for(const hz of [1,2,5,10]){
    const t=monitor({id:'stay',behavior:'dwell',zone:[.5,0,1,1],hold_ms:8000},
      {id:'group',behavior:'crowd',zone,min_people:2,hold_ms:4000},
      {id:'walk',behavior:'loiter',zone,hold_ms:4000},gate)
    const hits=[]
    for(let i=0;i<=14*hz;i++){
      const ms=i*1000/hz,boxes=[person(500+(i%2?5:-5))]
      if(ms<5000||ms>=8000)boxes.push(person(80+ms/100))
      const {events}=sample(t,ms,...boxes)
      for(const {behavior} of events)hits.push([ms,behavior.ids])
    }
    assert.deepEqual(hits,[[4000,['group']],[8000,['stay']],[12000,['group']]])
  }
})

test('behavior dwell: distinct clocks, edge chatter, sustained exit and re-entry',()=>{
  const t=monitor({id:'door',behavior:'dwell',zone:[.5,0,1,1],hold_ms:1000})
  const hits=[]
  const observe=(ms,...xs)=>{
    for(const event of sample(t,ms,...xs.map(x=>person(x))).events)hits.push([ms,event.track.track_id])
  }
  ;[317,325,318,326,340,355,350,325,315,345,350,350,300,285,285,310,350,355,360]
    .forEach((x,i)=>observe(i*500,x,...(i>=5?[510]:[])))
  assert.deepEqual(hits,[[3000,1],[3500,2],[9000,1]])
})

test('finite directed crossing, return, exact line, extension, weak link and interruption',()=>{
  function sequence(xs,rule=gate){
    const t=monitor(rule)
    return xs.flatMap((x,i)=>sample(t,i*400,person(Math.abs(x),x<0?.25:.9)).events.map(e=>e.track.samples.at(-1).seq))
  }
  const roundTrip=[255,285,320,355,370,365,340,315,285]
  assert.deepEqual(sequence(roundTrip),[4,9])
  assert.deepEqual(sequence(roundTrip,{...gate,direction:'positive'}),[9])
  assert.deepEqual(sequence(roundTrip,{...gate,direction:'negative'}),[4])
  assert.deepEqual(sequence(roundTrip,{...gate,line:[.5,.5,.5,.9]}),[])
  assert.deepEqual(sequence(roundTrip,{...gate,line:[.5,.4375,.5,.9]}),[])
  for(const xs of [[290,320,320,350],[310,315,325,317,310],[300,-315,345],[290,317,324,318,290]]){
    assert.deepEqual(sequence(xs),[])
  }
  const t=monitor(gate)
  sample(t,0,person(290))
  assert.equal(sample(t,1600,person(350)).events.length,0)
})

test('loiter window rejects waiting, jitter and queues, triggers once on repeated returns',()=>{
  const run=xs=>{
    const t=monitor({id:'check',behavior:'loiter',zone,hold_ms:4000})
    return xs.flatMap((x,i)=>sample(t,i*250,person(x)).events)
  }
  for(const dx of [()=>0,i=>i%2?6:-6,i=>i*5])
    assert.equal(run(Array.from({length:42},(_,i)=>180+dx(i))).length,0)
  const walk=[200,240,280,320,360,320,280,240,200,240,280,320,360,320,280,240,200]
  const hits=run([...walk,...walk])
  assert.equal(hits.length,1)
  assert.equal(hits[0].track.samples.at(-1).ms,4000)
  assert.equal(hits[0].track.samples.length,17)
})

test('visible crowd needs sustained occupancy and real recovery, no reset on stalls',()=>{
  const t=monitor({id:'busy',behavior:'crowd',zone,hold_ms:1000,min_people:2})
  const alerts=[]
  for(const [i,n] of [2,1,2,2,2,1,2,2,2,1,1,1,1,1,2,2,2].entries()){
    if(i===6)t.interrupt()
    const {events}=sample(t,500*i,...[person(100),person(500)].slice(0,n))
    for(const {behavior,track} of events){
      assert.equal(track,undefined)
      assert.equal(behavior.crowd.length,3)
      alerts.push(i)
    }
  }
  assert.deepEqual(alerts,[4,16])
})

test('behavior snapshots are immutable and fit the offline observation budget',()=>{
  const t=monitor({id:'busy',behavior:'crowd',zone,hold_ms:4000,min_people:8},
    {id:'wait',behavior:'dwell',zone,hold_ms:8000})
  const boxes=Array.from({length:64},(_,i)=>person(40+i*8))
  const hits=[]
  for(let i=0;i<150;i++)hits.push(...sample(t,100*i,...boxes).events)
  assert.equal(hits.length,33)
  assert.equal(hits[0].behavior.crowd.length,41)
  assert.equal(hits[1].track.samples.length,81)
  for(const {track,behavior} of hits){
    const raw=observation(version.slice(0,32),Array(64).fill({x:.1234,y:.5678}),
      track&&{session_id:version.slice(0,32),...track},behavior)
    assert.ok(raw.length<16384)
  }
})

test('slow sampling discards old positions before a later crossing',()=>{
  const t=monitor(gate)
  for(let i=0;i<80;i++)sample(t,i*1000,person(295))
  const {events}=sample(t,80000,person(340))
  assert.equal(events[0].track.samples[0].ms,70000)
})

test('equal-cost assignments use the exclusive box first and preserve point indices',()=>{
  for(const direction of [-1,1])for(const reverse of [false,true]){
    const tracker=new Tracker({strict:true,dwellMs:3000})
    const box=x=>({x:x-40,y:180,w:80,h:160,score:.9})
    for(let ms=0;ms<4000;ms+=500){
      const boxes=[box(320)]
      if(ms>=1000)boxes.push(box(320+80*direction))
      sample(tracker,ms,...boxes)
    }
    // One detection is equally close to both predictions. The other is
    // reachable only by the first track. Both assignments cost 40 pixels.
    const pair=[box(320-40*direction),box(320+40*direction)]
    const {alerts,visible,lost,points}=sample(tracker,4000,...(reverse?pair.reverse():pair))
    assert.deepEqual(lost,[])
    assert.deepEqual(visible.map(v=>v.id),reverse?[2,1]:[1,2])
    assert.deepEqual(alerts.map(a=>a.track_id),[2])
    assert.equal(alerts[0].point_index,reverse?0:1)
    assert.equal(points[alerts[0].point_index].x,(320+40*direction)/640)
  }
})

test('pressure uses both limits and separates blocked, retrying and unsent photos',()=>{
  assert.equal(pressure(44,0),'normal')
  assert.equal(pressure(45,0),'near')
  assert.equal(pressure(50,0),'full')
  assert.equal(pressure(1,Math.ceil(.9*capacity.bytes)),'near')
  assert.equal(pressure(1,capacity.bytes),'full')
  assert.equal(admission(49,capacity.bytes-1,1,capacity.reserve+1),null)
  const row={captured:1,blob:{size:42}}
  const s=selectPending([row,{...row,attempts:1,next:100},{...row,blocked:'review',attempts:2}],10)
  assert.equal(s.count,3)
  assert.equal(s.held,1)
  assert.equal(s.retrying,1)
  assert.equal(s.bytes,126)
  assert.equal(s.ready,row)
})

test('a missed regional write requires fresh confirmation, cooldown and dwell',()=>{
  const p=new Presence(true,3000)
  const trigger=times=>times.filter(ms=>p.observe(1,ms))
  assert.deepEqual(trigger([0,1000,3000]),[3000])
  p.retryAfterMiss(8000)
  assert.deepEqual(trigger([3500,5000,7000]),[])
  p.interrupt()
  assert.deepEqual(trigger([8000,9000,10000,11000,12000]),[11000])
  p.retryAfterMiss(17000)
  for(const ms of [12500,15000,17500])assert.equal(p.observe(0,ms),false)
  assert.deepEqual(trigger([18000,20000,21000]),[21000])
})

test('re-arm only the affected track and never reconstruct a departed target',()=>{
  const t=new Tracker({strict:true,dwellMs:1000})
  const boxes=[100,400].map(x=>({x,y:100,w:80,h:200,score:.95}))
  const observe=(ms,visible=boxes)=>t.observe({seq:ms+1,ms,width:640,height:640,boxes:visible}).alerts
  observe(0);observe(500)
  const first=observe(1000)
  assert.equal(first.length,2)
  const id=first[0].track_id
  assert.ok(t.retryAfterMiss(id,6000))
  for(const ms of [1500,2500,3500,4500,5500])assert.deepEqual(observe(ms),[])
  const retry=observe(6000)
  assert.deepEqual(retry.map(a=>a.track_id),[id])
  assert.ok(retry[0].samples.every(s=>s.ms>1000))
  observe(6500,[]);observe(8500,[])
  assert.ok(!t.retryAfterMiss(id,13500))
})
