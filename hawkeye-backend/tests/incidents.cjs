// Disposable loopback server with the fixture policy and no external workers.
const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const base='http://127.0.0.1:18081'
const device='RULE-CI'
const episode='1'.repeat(32)
const captured=String(Date.now())

;(async()=>{
 assert.equal(process.env.HAWKEYE_ADDR,'127.0.0.1:18081')
 assert.equal(process.env.HAWKEYE_ACCESS_CONTROL,'1')
 assert.match(process.env.HAWKEYE_DSN?.split('?')[0].split('/').at(-1)||'',/^(stage_ci|hk_test_\w+)$/,
  'requires a disposable test schema')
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
  const snap=async(k,points,expected=200,device_id=device)=>{
   const data={device_id,request_id:k.repeat(32),captured_ms:captured,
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
  // A second login keeps a review open while the admin closes, reopens and
  // starts another review. Status and last capture alone cannot distinguish it.
  const username='incident-ci',password=require('node:crypto').randomBytes(24).toString('hex')
  const account=async action=>(await client.post(base+'/api/access/users',{headers:{'X-CSRF-Token':csrf},
   data:action==='set'?{action,username,password,role:'operator',devices:[device]}:{action,username}})).status()
  assert.equal(await account('set'),204)
  const op=await browser.newPage({viewport:{width:390,height:844}})
  op.setDefaultTimeout(8000)
  op.on('pageerror',e=>errors.push(e.message))
  await op.route('**/*',r=>r.request().url().startsWith(base+'/')?r.continue():r.abort())
  assert.equal((await op.request.post(base+'/login',{data:{username,password}})).status(),200)
  const history=id=>get('/api/events/history?id='+id)
  const change=(row,status,verdict)=>({filename:row.filename,status,verdict,
   expected_status:row.status,expected_latest:row.members.at(-1),expected_revision:row.revision})
  const startReview=async id=>assert.equal(await update(change(await history(id),'reviewing')),200)
  await startReview(initial.ID)
  await op.goto(base+'/app')
  await op.locator('[data-history="'+initial.ID+'"]').click()
  const panel=op.locator('#he-log')
  const stale=panel.getByRole('button',{name:'误报并关闭'})
  await stale.waitFor()
  const old=await history(initial.ID)
  assert.equal(await update(change(old,'closed','confirmed')),200)
  assert.equal(await update(change(await history(initial.ID),'open')),200)
  await startReview(initial.ID)
  const staleResponse=op.waitForResponse(r=>r.url()===base+'/api/events/update')
  await stale.click()
  assert.equal((await staleResponse).status(),409,'previous review must not close a new round')
  await panel.getByText(/请刷新进度/).waitFor()
  const fresh=await history(initial.ID)
  assert.equal(fresh.status,'reviewing')
  assert.notEqual(old.revision,fresh.revision)
  const token=await op.evaluate(()=>document.cookie.split('; ').find(s=>s.startsWith('csrf=')).slice(5))
  const competing=await history(growth.ID)
  const results=await Promise.all([update(change(fresh,'closed','confirmed')),
   op.request.post(base+'/api/events/update',{headers:{'X-CSRF-Token':token},
    data:change(competing,'closed','uncertain')}).then(r=>r.status())])
  assert.deepEqual([...results].sort(),[200,409])
  for(const id of fresh.members){
   const row=await history(id)
   assert.equal(row.status,'closed')
   const verdicts=row.steps.filter(s=>s.Kind==='review')
   assert.equal(verdicts.length,2)
   assert.equal(verdicts[1].State,results[0]===200?'confirmed':'uncertain')
   assert.ok(verdicts[1].Reason.startsWith(results[0]===200?'admin:':'operator:'))
  }
  await op.close()
  assert.equal(await account('revoke'),204)
  // Removal from the middle leaves both the selected and latest IDs intact.
  const middle=await snap('f',[p])
  const last=await snap('0',[p])
  await startReview(next.id)
  const prior=await history(next.id)
  assert.deepEqual(prior.members,[next.id,middle.id,last.id])
  const deleted=await client.post(base+'/delete?id='+middle.id+'&filename='+encodeURIComponent(middle.filename),
   {headers:{'X-CSRF-Token':csrf}})
  assert.equal(deleted.status(),200)
  assert.equal(await update(change(prior,'closed','confirmed')),409)
  const after=await history(next.id)
  assert.deepEqual(after.members,[next.id,last.id])
  assert.equal(await update(change(after,'closed','uncertain')),200)
  // Quick close must use the snapshot shown on the card, even after reopen.
  const single=await snap('1',null,200,'SINGLE-CI')
  await page.goto(base+'/app')
  await page.waitForFunction(()=>document.querySelector('#live').textContent.includes('已连接'))
  const quick=page.locator('[data-event="'+single.id+'"]').getByRole('button',{name:'确认关闭'})
  await quick.waitFor()
  const card=(await get('/api/events?device_id=SINGLE-CI')).events[0]
  assert.ok(card.QuickRevision)
  assert.equal(card.QuickRevision,(await history(single.id)).revision)
  await startReview(single.id)
  assert.equal(await update(change(await history(single.id),'closed','confirmed')),200)
  assert.equal(await update(change(await history(single.id),'open')),200)
  const refused=page.waitForResponse(r=>r.url()===base+'/api/events/update')
  await quick.click()
  assert.equal((await refused).status(),409)
  await page.getByText('处置已更新，请重新核对').waitFor()
  await startReview(manual.id)
  await page.goto(base+'/manage')
  await page.locator('#nav-dash').click()
  const filter=page.locator('#event-status')
  const select=async value=>{
   const read=page.waitForResponse(r=>r.url()===base+'/api/events?status='+value)
   await filter.selectOption(value)
   assert.equal((await read).status(),200)
  }
  await select('reviewing')
  await page.locator('[data-history="'+manual.id+'"]').waitFor()
  await page.locator('[data-history="'+single.id+'"]').waitFor({state:'detached'})
  await select('pending')
  const item=page.locator('.event-item').filter({has:page.locator('[data-history="'+single.id+'"]')})
  await item.waitFor()
  assert.ok(await page.locator('[data-history="'+manual.id+'"]').isVisible())
  const accepted=page.waitForRequest(r=>r.url()===base+'/api/events/update')
  const closed=page.waitForResponse(r=>r.url()===base+'/api/events/update')
  await item.locator('.btn-ack').click()
  assert.equal((await closed).status(),200)
  assert.ok((await accepted).postDataJSON().expected_revision)
  assert.equal((await history(single.id)).status,'closed')
  console.log('Quick close after reopen and pending/reviewing dashboard filters PASS')
  console.log('Two reviewers, stale reopened timeline, conflicting verdicts and removed evidence PASS')
  assert.deepEqual(errors,[])
  console.log('Unknown count, risk escalation, scoped incident history, stale update, group review, reopen and new visit PASS')
 }finally{await browser.close()}
})().catch(e=>{console.error(e.message.slice(0,480),e.stack.split('\n').filter(l=>l.includes('incidents.cjs')).slice(-2));process.exitCode=1})
