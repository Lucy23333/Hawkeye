// Disposable loopback only. A synthetic stream feeds the real camera, queue,
// Go rules and review UI. The fake worker supplies detector coordinates.
const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const base='http://127.0.0.1:18081'
;(async()=>{
 assert.equal(process.env.HAWKEYE_ADDR,'127.0.0.1:18081')
 assert.match(process.env.HAWKEYE_DSN?.split('?')[0].split('/').at(-1)||'',/^(stage_ci|hk_test_\w+)$/)
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--disable-background-networking','--no-proxy-server']})
 try{
  const page=await browser.newPage({viewport:{width:390,height:844}})
  page.setDefaultTimeout(12000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',r=>r.request().url().startsWith(base+'/')?r.continue():r.abort())
  const client=page.request
  assert.equal((await client.post(base+'/login',{data:{username:'testadmin',password:process.env.ADMIN_PASS}})).status(),200)
  await page.addInitScript(()=>{
   navigator.mediaDevices.getUserMedia=async()=>{
    const c=document.createElement('canvas')
    window.sourceCanvas=c
    c.width=window.frameWidth||960;c.height=c.width*9/16
    setInterval(()=>c.getContext('2d').fillRect(0,0,c.width,c.height),50)
    return c.captureStream(20)
   }
   window.connected=false
   Object.defineProperty(navigator,'onLine',{get:()=>window.connected})
   window.Worker=class {
    constructor(){queueMicrotask(()=>this.onmessage({data:{ready:true}}))}
    postMessage(){
     window.inferences=(window.inferences||0)+1
     const boxes=[]
     for(const x of window.targets||[80])boxes.push({x,y:180,w:80,h:140,score:.875})
     queueMicrotask(()=>this.onmessage({data:{boxes}}))
    }
    terminate(){}
   }
  })
  const events=async()=> (await (await client.get(base+'/api/events?device_id=RULE-CI')).json()).events
  const tracked=async()=> (await events()).filter(e=>e.Rule.observation?.track)
  assert.equal((await tracked()).length,0)
  await page.goto(base+'/camera?id=RULE-CI')
  const start=page.locator('#start')
  assert.ok(!await page.locator('#tracking').isChecked())
  await page.locator('#tracking').check()
  assert.ok(await page.locator('#behaviorRow').isHidden())
  await page.locator('#rate').selectOption('5')
  await page.locator('#dwell').selectOption('3')
  await start.click()
  assert.ok(await page.locator('#tracking').isDisabled())
  await page.waitForFunction(()=>document.querySelector('#stats').textContent.includes('#1 1.'))
  await page.evaluate(()=>{window.targets=[80,440]})
  await page.waitForFunction(()=>document.querySelector('#sync').textContent.includes('待传 1 张'))
  await page.evaluate(()=>{window.targets=[440]})
  await page.waitForFunction(()=>document.querySelector('#sync').textContent.includes('待传 2 张'))
  assert.equal((await tracked()).length,0)
  await page.evaluate(()=>{window.connected=true;window.dispatchEvent(new Event('online'))})
  await page.waitForFunction(()=>document.querySelector('#detail').textContent.includes('2 张'))
  await start.click()
  const rows=(await tracked()).reverse()
  assert.equal(rows.length,2)
  const tracks=rows.map(e=>e.Rule.observation.track)
  assert.deepEqual(tracks.map(t=>t.track_id),[1,2])
  assert.equal(tracks[0].session_id,tracks[1].session_id)
  assert.ok(tracks[1].samples[0].ms>tracks[0].samples[0].ms)
  assert.deepEqual(rows.map(e=>e.Rule.people),[2,1])
  for(const [i,t] of tracks.entries()){
   assert.equal(rows[i].Rule.incident_id,rows[i].ID)
   assert.equal(rows[i].Rule.notification.action,'initial')
   assert.deepEqual([t.width,t.height],[960,540])
   assert.ok(t.samples.at(-1).ms-t.samples[0].ms>=3000)
   assert.equal(t.samples[0].box[3],.5)
   assert.equal(t.samples[0].score,.875)
  }
  // Simultaneous confirmations receive separate requests even within a
  // configured merge window. Restarting the camera replaces the session.
  await page.evaluate(()=>{window.targets=[80,440]})
  await page.locator('#dwell').selectOption('0')
  await start.click()
  assert.match(await page.locator('#detail').innerText(),/0 张/)
  await page.waitForFunction(()=>document.querySelector('#detail').textContent.includes('2 张'))
  await start.click()
  const all=await tracked()
  assert.equal(all.length,4)
  assert.equal(new Set(all.map(e=>e.Rule.incident_id)).size,4)
  assert.equal(new Set(all.map(e=>e.Rule.observation.episode_id)).size,4)
  assert.notEqual(all[0].Rule.observation.track.session_id,tracks[0].session_id)
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await page.goto(base+'/app')
  await page.locator('[data-history="'+rows[0].ID+'"]').click()
  await page.locator('#he-log summary').filter({hasText:'目标 #1 轨迹'}).click()
  await page.locator('#he-log').getByText(/960 × 540/).waitFor()
  const slider=page.getByRole('slider',{name:'查看轨迹采样帧'})
  const trace=tracks[0].samples
  assert.ok((await page.locator('.he-track output').innerText()).includes('+'+(trace.at(-1).ms-trace[0].ms)+' ms'))
  await slider.press('Home')
  assert.match(await page.locator('.he-track output').innerText(),/\+0 ms/)
  assert.equal(await page.locator('.he-track circle[fill="#ffd281"]').count(),1)
  assert.ok(await page.locator('#he-log').evaluate(e=>e.scrollWidth<=e.clientWidth))
  // Without a Windows client, a configured browser independently observes
  // a crossing, sustained entry and a second person, all while offline.
  await page.goto(base+'/camera?id=BEHAVIOR-CI')
  const eventsForDevice=async()=> (await (await client.get(base+'/api/events?device_id=BEHAVIOR-CI')).json()).events
  await page.locator('#tracking').check()
  assert.ok(!await page.locator('#behavior').isChecked())
  await page.locator('#behavior').check()
  assert.ok(await page.locator('#zone').isHidden())
  assert.match(await page.locator('#rule').innerText(),/逆行/)
  assert.match(await page.locator('#rule').innerText(),/lab-v2 · 1280 × 720/)
  await page.locator('#rate').selectOption('5')
  await start.click()
  await page.getByText(/画幅 960 × 540 与标定 1280 × 720 不符/).waitFor()
  assert.ok(await page.locator('#snap').isEnabled())
  assert.equal(await page.evaluate(()=>window.inferences||0),0)
  await start.click()
  await page.evaluate(()=>{window.frameWidth=1280;window.targets=[250]})
  await start.click()
  await page.waitForFunction(()=>window.inferences>=3)
  await page.evaluate(()=>{window.targets=[310]})
  await page.waitForFunction(()=>document.querySelector('#sync').textContent.includes('待传 2 张'))
  await page.evaluate(()=>{window.targets=[310,60]})
  await page.waitForFunction(()=>document.querySelector('#sync').textContent.includes('待传 3 张'))
  assert.equal((await eventsForDevice()).length,0)
  await page.evaluate(()=>{window.sourceCanvas.width=720;window.sourceCanvas.height=1280})
  await page.getByText(/画幅 720 × 1280 与标定 1280 × 720 不符/).waitFor()
  await page.evaluate(()=>{window.connected=true;window.dispatchEvent(new Event('online'))})
  await page.waitForFunction(()=>document.querySelector('#detail').textContent.includes('3 张'))
  assert.match(await page.locator('#stats').innerText(),/仅可手动抓拍/)
  await start.click()
  const behaviorRows=(await eventsForDevice()).reverse()
  assert.equal(behaviorRows.length,3)
  assert.deepEqual(behaviorRows.map(e=>e.Rule.hits.map(h=>h.id)),[
    ['person','gate','wrong-way'],['person','enter'],['person','gather']])
  assert.deepEqual(behaviorRows.map(e=>e.Rule.risk_level),['warning','attention','warning'])
  assert.ok(behaviorRows.every(e=>e.Rule.rule_version===e.Rule.observation.behavior.version))
  assert.ok(behaviorRows[2].Rule.observation.behavior.crowd.length>=2)
  assert.deepEqual(behaviorRows[2].Rule.observation.behavior.frame,[1280,720])
  assert.ok(!behaviorRows[2].Rule.observation.track)
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await page.goto(base+'/app')
  await page.locator('[data-history="'+behaviorRows[0].ID+'"]').click()
  await page.locator('#he-log').getByText(/逆行 · 正侧 → 负侧/).first().waitFor()
  await page.locator('#he-log summary').filter({hasText:'查看判定依据'}).click()
  await page.locator('#he-log').getByText('行为标定画幅 1280 × 720').waitFor()
  await page.locator('#he-log summary').filter({hasText:'目标 #1 轨迹'}).click()
  await page.locator('.he-track line').first().waitFor({state:'attached'})
  assert.ok(await page.locator('#he-log').evaluate(e=>e.scrollWidth<=e.clientWidth))
  console.log('Offline crossing, wrong way, dwell, crowd and review overlay PASS')
  // At the second alert the detector returns the shared box first. Replay
  // that tie through the served tracker and check both persisted point indices.
  const captures=await page.evaluate(async()=>{
   const {Tracker}=await import('/vision/tracking.mjs')
   const {observation}=await import('/vision/incident.mjs')
   const tracker=new Tracker({strict:true,dwellMs:3000})
   const uuid=()=>crypto.randomUUID().replaceAll('-','')
   const session_id=uuid(),frames=[]
   const canvas=document.createElement('canvas')
   canvas.width=canvas.height=640
   const ctx=canvas.getContext('2d')
   for(let ms=0;ms<=4000;ms+=500){
    const centers=ms<1000?[320]:ms<4000?[320,400]:[360,280]
    const boxes=centers.map(x=>({x:x-40,y:180,w:80,h:160,score:.9}))
    const {alerts,points}=tracker.observe({seq:ms/500+1,ms,width:640,height:640,boxes})
    for(const a of alerts){
     ctx.clearRect(0,0,640,640)
     ctx.fillStyle='white'
     for(const b of boxes)ctx.fillRect(b.x,b.y,b.w,b.h)
     frames.push({request_id:uuid(),observation:observation(uuid(),points,{...a,session_id}),
      jpeg:canvas.toDataURL('image/jpeg').split(',')[1]})
    }
   }
   return frames
  })
  assert.equal(captures.length,2)
  for(const {request_id,observation,jpeg} of captures){
   const res=await client.post(base+'/upload',{headers:{'X-Device-Key':process.env.DEVICE_KEY},multipart:{
    device_id:'TIE-CI',request_id,observation,captured_ms:String(Date.now()),person_count:'2',capture_source:'detector',
    image:{name:'pair.jpg',mimeType:'image/jpeg',buffer:Buffer.from(jpeg,'base64')}}})
   assert.equal(res.status(),200)
  }
  const saved=(await (await client.get(base+'/api/events?device_id=TIE-CI')).json()).events.reverse()
  assert.deepEqual(saved.map(({Rule:{observation:{track,points}}})=>
   [track.track_id,track.samples.at(-1).ms,track.point_index,points[track.point_index].x]),
   [[1,3000,0,.5],[2,4000,0,.5625]])
  console.log('Equal-cost pair, reversed detection order and persisted foot points PASS')
  assert.deepEqual(errors,[])
  console.log('Independent offline dwell, simultaneous alerts, session isolation and timeline PASS',
    tracks.map(t=>[t.samples.length,t.samples.at(-1).ms-t.samples[0].ms]))
 }finally{await browser.close()}
})().catch(e=>{console.error(e.message.slice(0,350),e.stack.split('\n').filter(l=>l.includes('tracking.cjs')).slice(-2));process.exitCode=1})
