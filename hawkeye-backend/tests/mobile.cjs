const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const mobile='https://127.0.0.1:18443',admin='http://127.0.0.1:18081'
;(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,timeout:90000,args:['--no-proxy-server','--disable-background-networking','--no-first-run','--disable-gpu','--ignore-certificate-errors-spki-list='+process.env.SPKI]})
 const errors=[]
 async function camera() {
   const ctx=await browser.newContext({viewport:{width:390,height:844}})
   const p=await ctx.newPage()
   p.on('pageerror',e=>{console.log('page error',e.message);errors.push(e.message)})
   await p.addInitScript(()=>{
    navigator.mediaDevices.getUserMedia=async()=>{
     const c=document.createElement('canvas')
     c.width=480;c.height=360
     const d=c.getContext('2d')
     setInterval(()=>{d.fillStyle='#153246';d.fillRect(0,0,480,360);d.fillStyle='white';d.fillText('Frame '+Date.now(),20,40)},90)
     return c.captureStream(10)
    }
   })
   await p.goto(mobile)
   return p
 }
 try{
 const a=await browser.newPage({viewport:{width:1050,height:820}})
 assert.equal((await a.request.post(admin+'/login',{data:{username:'testadmin',password:process.env.ADMIN_PASS}})).status(),200)
 await a.goto(admin+'/pairing')
 async function bind(p) {
   await a.locator('#issue').click()
   await a.waitForFunction(()=>document.querySelector('#result').textContent.includes('MOB-'))
   const [code,id]=(await a.locator('#result').innerText()).split(/\s+·\s+/)
   await p.locator('#code').fill(code)
   await p.locator('button').click()
   await p.waitForURL(mobile+'/camera')
   await p.waitForFunction(()=>document.getElementById('device').textContent.startsWith('MOB-'))
   assert.equal(await p.locator('#device').innerText(),id)
   await a.reload()
   await a.waitForSelector('article')
   return {code,id}
 }
 const t=await camera(),u=await camera()
 const first=await bind(t)
 await u.locator('#code').fill(first.code);await u.locator('button').click()
 await u.waitForFunction(()=>document.querySelector('output').textContent.includes('失败'))
 const second=await bind(u)
 assert.notEqual(first.id,second.id)
 for(const path of ['/app','/api/events','/settings','/login','/uploads/test.jpg','/pairing','/clips','/api/clips','/verification','/api/verification']){
  assert.equal(await t.evaluate(async path=>(await fetch(path)).status,path),404)
 }
 // A phone with an empty scene must appear before it uploads anything.
 const beat=(state,length)=>t.evaluate(async({state,length})=>
   (await fetch('/beat',{method:'POST',headers:{'X-Hawkeye-Mobile':'1','X-Camera-State':state,
     'X-Last-Frame-Ms':'12000','X-Last-Inference-Ms':'1000','X-Queue-Length':length,
     'X-Oldest-Ms':length==='0'?'0':'500'}})).status,{state,length})
 const health=async()=> (await (await a.request.get(admin+'/api/devices')).json()).find(d=>d.id===first.id)?.health
 assert.equal(await beat('inference_stale','2'),204)
 const stale=await health()
 assert.equal(stale.state,'inference_stale')
 assert.deepEqual([stale.last_frame_ms,stale.last_inference_ms,stale.queue_length,stale.oldest_ms],[12000,1000,2,500])
 assert.equal(await beat('active','bad'),400)
 assert.equal((await health()).state,'inference_stale')
 const list=await (await a.request.get(admin+'/pairing?list=1')).json()
 assert.equal(list.find(d=>d.id===first.id).state,'inference_stale')
 assert.equal(await beat('manual','0'),204)
 const cleared=await health()
 assert.deepEqual([cleared.state,cleared.queue_length,cleared.oldest_ms],['manual',0,0])
 console.log('paired phone diagnostics before capture, rejected invalid report and queue drain PASS')
 const captured=Date.now()
 const upload=(p,id,key,ms=captured)=>p.evaluate(async({id,key,ms})=>{
    const c=document.createElement('canvas')
    const form=new FormData()
    form.append('image',await new Promise(resolve=>c.toBlob(resolve,'image/jpeg')),'img.jpg')
    for(const [k,v] of Object.entries({capture_source:'detector',person_count:'1',request_id:key,captured_ms:String(ms),device_id:id}))form.append(k,v)
    const r=await fetch('/upload',{method:'POST',headers:{'X-Hawkeye-Mobile':'1'},body:form})
    return r.ok?await r.json():r.status
 },{id,key,ms})
 const req='a'.repeat(32)
 assert.equal(await upload(t,second.id,req),403)
 const dup=await Promise.all([upload(u,second.id,req),upload(u,second.id,req)])
 assert.equal(dup[0].id,dup[1].id)
 assert.ok(dup.some(x=>x.duplicate)&&dup.some(x=>!x.duplicate))
 assert.equal(dup[0].rule.status,'alert')
 assert.equal(await upload(u,second.id,req,captured+1),409)
 console.log('two devices, TLS, single-use code, ID guard, restricted routes, concurrent replay OK')
 await t.locator('#auto').uncheck()
 await t.locator('#start').click()
 await t.waitForFunction(()=>!document.querySelector('#snap').disabled)
 await t.waitForTimeout(350)
 await t.context().setOffline(true)
 for(let i=0;i<20;i++){
  await t.locator('#snap').click()
  await t.waitForFunction(()=>!document.querySelector('#snap').disabled)
 }
 const count=()=>t.evaluate(()=>new Promise((res,rej)=>{
   const o=indexedDB.open('hawkeye-'+document.body.dataset.mobile)
   o.onsuccess=()=>{const r=o.result.transaction('frames').objectStore('frames').count();r.onsuccess=()=>res(r.result)}
 }))
 assert.equal(await count(),20)
 console.log('offline, 20 pending')
 // Wait from the LAST capture so all twenty cross the one-minute threshold.
 await t.waitForTimeout(60500)
 await a.reload()
 await a.waitForFunction(()=>document.getElementById('list').textContent.includes('离线'))
 console.log('offline >60s, stale heartbeat detected')
 const pendingBytes=await t.evaluate(()=>new Promise((resolve,reject)=>{
   const db=indexedDB.open('hawkeye-'+document.body.dataset.mobile)
   db.onsuccess=()=>{
     const records=db.result.transaction('frames').objectStore('frames').getAll()
     records.onerror=()=>reject(records.error)
     records.onsuccess=()=>resolve(records.result.reduce((n,row)=>n+row.blob.size,0))
   }
 }))
 const reconnected=performance.now()
 let retries=0
 t.on('response',res=>{
   if(res.url()===mobile+'/upload'&&res.ok())retries++
 })
 await t.context().setOffline(false)
 await t.reload()
 for(let i=0;i<100 && await count();i++)await t.waitForTimeout(300)
 assert.equal(await count(),0)
 assert.equal(retries,20)
 console.log('20 drained in %d ms, queued image blob bytes %s',Math.round(performance.now()-reconnected),
   pendingBytes||'unavailable')
 const drained=await (await a.request.get(admin+'/api/events?device_id='+first.id)).json()
 assert.equal(drained.events.length,20)
 for(const {Rule:r} of drained.events){
   assert.equal(r.time_basis,'received_ms')
   assert.equal(r.clock_status,'late_or_slow')
   assert.ok(r.delayed&&r.received_ms-r.captured_ms>60000&&r.decided_ms>=r.received_ms)
   assert.equal(r.status,'review')
   assert.equal(r.notification.action,'none')
 }
 console.log('20 delayed manual captures retained for review without alerts')
 await t.locator('#auto').uncheck();await t.locator('#start').click()
 await t.waitForTimeout(11000)
 await a.reload()
 await a.waitForFunction(()=>document.getElementById('list').textContent.includes('手动采集'))
 assert.equal(await a.locator('#result').innerText(),'')
 if(process.env.TEST_SCREENSHOT)await a.screenshot({path:process.env.TEST_SCREENSHOT})
 a.once('dialog',d=>d.accept())
 await a.locator('article').filter({hasText:first.id}).locator('button').click()
 await a.waitForFunction(()=>document.getElementById('list').textContent.includes('已撤销'))
 assert.equal(await upload(t,first.id,req),401)
 // Use the surviving device for a real capture and receipt. Only the detector
 // and video input are synthetic. Three outside samples, a short entry,
 // one outside sample, then a continuous visit on the right.
 await u.evaluate(()=>{
   window.samples=[]
   window.captures=[]
   const encode=HTMLCanvasElement.prototype.toBlob
   HTMLCanvasElement.prototype.toBlob=function(...args){
     window.captures.push(window.samples.length)
     return encode.apply(this,args)
   }
   window.Worker=class {
     constructor(){queueMicrotask(()=>this.onmessage({data:{ready:true}}))}
     postMessage(){
       samples.push(performance.now())
       const boxes=[{x:100,y:120,w:100,h:200}]
       if (samples.length>3 && samples.length!==6) boxes.push({x:400,y:120,w:100,h:200})
       this.onmessage({data:{boxes}})
     }
     terminate(){}
   }
 })
 assert.equal(await u.locator('#eco').isChecked(),false)
 assert.equal(await u.locator('#strict').isChecked(),false)
 assert.equal(await u.locator('#zone').inputValue(),'all')
 assert.equal(await u.locator('#dwell').inputValue(),'0')
 await u.locator('#zone').selectOption('custom')
 await u.locator('#map').scrollIntoViewIfNeeded()
 const region=await u.locator('#map').boundingBox()
 await u.mouse.move(region.x+region.width*.8,region.y+region.height*.8)
 await u.mouse.down()
 await u.mouse.move(region.x+region.width*.2,region.y+region.height*.2,{steps:3})
 await u.mouse.up()
 assert.ok(Math.abs(Number(await u.locator('#left').inputValue())-20)<=1)
 assert.ok(Math.abs(Number(await u.locator('#bottom').inputValue())-80)<=1)
 await u.locator('#left').fill('90')
 await u.locator('#start').click()
 assert.match(await u.locator('#notice').innerText(),/范围无效/)
 assert.equal(await u.evaluate(()=>window.samples.length),0)
 await u.locator('#zone').selectOption('right')
 assert.equal(await u.locator('#left').inputValue(),'50')
 await u.locator('#dwell').selectOption('3')
 await u.locator('#eco').check()
 await u.locator('#strict').check()
 assert.match(await u.locator('#rule').innerText(),/漏报/)
 const received=u.waitForResponse(r=>r.url()===mobile+'/upload')
 await u.locator('#start').click()
 assert.ok(await u.locator('#strict').isDisabled())
 assert.ok(await u.locator('#zone').isDisabled())
 assert.ok(await u.locator('#dwell').isDisabled())
 const ack=await (await received).json()
 assert.equal(ack.rule.status,'alert')
 await u.waitForFunction(()=>window.samples.length>=window.captures[0]+2 && document.querySelector('#detail').textContent.includes('1 张'))
 const times=await u.evaluate(()=>window.samples)
 const shots=await u.evaluate(()=>window.captures)
 assert.equal(shots.length,1)
 assert.ok(shots[0]>=9 && times[shots[0]-1]-times[6]>=2980)
 assert.match(await u.locator('#stats').innerText(),/区域内 1 人/)
 assert.ok(await u.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
 assert.ok(times[7]-times[0]>=6600)
 assert.match(await u.locator('#timing').innerText(),/低负载/)
 await u.locator('#start').click()
 assert.equal(await u.locator('#eco').isDisabled(),false)
 assert.equal(await u.locator('#zone').isDisabled(),false)
 assert.equal(await u.locator('#dwell').isDisabled(),false)
 assert.equal(await u.locator('#timing').innerText(),'')
 console.log('zone, dwell, eco, strict confirmation, automatic capture and stop PASS')
 assert.deepEqual(errors,[])
 console.log('revocation isolation PASS')
 }finally{await browser.close()}
})().catch(e=>{console.log(e.name,e.stack.split('\n').filter(l=>l.includes('mobile.cjs')).slice(-2));process.exitCode=1})
