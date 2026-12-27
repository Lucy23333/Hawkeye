// Disposable loopback server with the fixture policy and no external workers.
const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const base='http://127.0.0.1:18081'
const device='RULE-CI'
const episode='1'.repeat(32)
const captured=String(Date.now())

;(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--disable-background-networking','--no-proxy-server']})
 try{
  const page=await browser.newPage({viewport:{width:390,height:844}})
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(8000)
  const client=page.request
  await page.route('**/*',r=>r.request().url().startsWith(base+'/')?r.continue():r.abort())
  assert.equal((await client.post(base+'/login',{data:{username:'testadmin',password:process.env.ADMIN_PASS}})).status(),200)
  await page.goto(base+'/app')
  const image=Buffer.from(await page.evaluate(()=>document.createElement('canvas').toDataURL('image/jpeg').split(',')[1]),'base64')
  const get=async path=>(await client.get(base+path)).json()
  const csrf=await page.evaluate(()=>document.cookie.split('; ').find(s=>s.startsWith('csrf=')).slice(5))
  const update=async data=>(await client.post(base+'/api/events/update',{headers:{'X-CSRF-Token':csrf},data})).status()
  const snap=async(k,points,expected=200)=>{
   const data={device_id:device,request_id:k.repeat(32),captured_ms:captured,
    capture_source:points?'detector':'manual',image:{name:'frame.jpg',mimeType:'image/jpeg',buffer:image}}
   if(points){
    data.person_count=String(points.length)
    data.observation=JSON.stringify({episode_id:episode,model:'fixture',points})
   }
   const r=await client.post(base+'/upload',{headers:{'X-Device-Key':process.env.DEVICE_KEY},multipart:data})
   assert.equal(r.status(),expected)
   if(expected===200)return r.json()
  }
  const baseline=await get('/api/queue')
  const manual=await snap('a')
  assert.equal(manual.rule.people,null)
  assert.equal((await snap('a')).rule.people,null)
  const p={x:0.2,y:0.4},q={x:0.8,y:0.4}
  const first=await snap('b',[p])
  assert.equal(first.rule.risk_level,'attention')
  const second=await snap('c',[p])
  assert.equal(second.rule.notification.action,'merged')
  assert.equal(await update({filename:first.filename,status:'reviewing',expected_latest:first.id}),409)
  const third=await snap('d',[p,{...q,from:[0.2,0.4]}])
  assert.equal(third.rule.incident_id,first.id)
  assert.deepEqual(third.rule.hits.map(h=>h.id),['person','door','exit'])
  assert.equal(third.rule.risk_level,'emergency')
  assert.equal(third.rule.notification.action,'escalated')
  await snap('d',[p,q],409)
  const before=await get('/api/queue')
  assert.equal((await get('/api/events?alerts=open&device_id='+device)).count,1)
  assert.equal(before.pending,baseline.pending+1)
  assert.equal(before.alerts,baseline.alerts+1)
  assert.equal(before.total,baseline.total+4)
  await page.reload()
  await page.locator('[data-history="'+third.id+'"]').click()
  const dialog=page.locator('#he-log')
  const action=async name=>dialog.getByRole('button',{name,exact:true}).click()
  await dialog.getByText('开始复核',{exact:true}).waitFor()
  assert.match(await dialog.innerText(),/最高紧急|紧急/)
  assert.match(await dialog.innerText(),/同一事件共 3 张/)
  await dialog.locator('summary').click()
  assert.match(await dialog.innerText(),/标定 lab-v1/)
  assert.match(await dialog.innerText(),/警戒线/)
  await action('开始复核')
  await action('误报并关闭')
  await dialog.getByText('重新打开',{exact:true}).waitFor()
  assert.match(await dialog.innerText(),/人工复核 · 误报/)
  assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth))
  assert.equal((await get('/api/queue')).pending,baseline.pending+0)
  const trace=await get('/api/events/history?id='+first.id)
  assert.equal(trace.status,'closed')
  assert.deepEqual(trace.members,[first.id,second.id,third.id])
  assert.ok(trace.steps.some(s=>s.State==='false_positive'&&s.Reason.startsWith('admin:')))
  assert.equal(await update({filename:first.filename,status:'reviewing'}),409)
  const next=await snap('e',[p])
  assert.equal(next.rule.notification.action,'initial')
  assert.notEqual(next.rule.incident_id,first.id)
  await action('重新打开')
  await dialog.getByText('开始复核',{exact:true}).waitFor()
  assert.equal((await get('/api/queue')).pending,baseline.pending+2)
  await page.goto(base+'/manage')
  await page.locator('#nav-dash').click()
  await page.locator('[data-history="'+first.id+'"]').click()
  await action('开始复核')
  await action('有效并关闭')
  await dialog.getByText('重新打开',{exact:true}).waitFor()
  assert.equal((await get('/api/queue')).pending,baseline.pending+1)
  // Use the actual browser observation and IndexedDB code. The simulated
  // detector adds a second person inside the higher-risk area after the ack.
  await page.addInitScript(()=>{
   navigator.mediaDevices.getUserMedia=async()=>{
    const c=document.createElement('canvas')
    c.width=640;c.height=640
    setInterval(()=>c.getContext('2d').fillRect(0,0,640,640),80)
    return c.captureStream(10)
   }
   window.Worker=class {
    constructor(){queueMicrotask(()=>this.onmessage({data:{ready:true}}))}
    postMessage(){
     const boxes=[{x:100,y:10,w:80,h:180}]
     if(window.growing)boxes.push({x:450,y:10,w:80,h:180})
     queueMicrotask(()=>this.onmessage({data:{boxes}}))
    }
    terminate(){}
   }
  })
  await page.goto(base+'/camera?id='+device)
  await page.locator('#start').click()
  await page.waitForFunction(()=>document.querySelector('#detail').textContent.includes('1 张'))
  await page.evaluate(()=>{window.growing=true})
  await page.waitForFunction(()=>document.querySelector('#detail').textContent.includes('2 张'))
  await page.locator('#start').click()
  const [growth,initial]= (await get('/api/events?device_id='+device)).events
  assert.equal(growth.Rule.notification.action,'escalated')
  assert.equal(growth.Rule.risk_level,'warning')
  assert.equal(growth.Rule.incident_id,initial.ID)
  assert.equal(growth.Rule.observation.points.length,2)
  assert.equal(initial.Rule.observation.model,'yolov8n-web-v1')
  assert.deepEqual(errors,[])
  console.log('Unknown count, risk escalation, scoped incident history, stale update, group review, reopen and new visit PASS')
 }finally{await browser.close()}
})().catch(e=>{console.error(e.message.slice(0,480),e.stack.split('\n').filter(l=>l.includes('incidents.cjs')).slice(-2));process.exitCode=1})
