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
 for(const path of ['/app','/api/events','/settings','/login','/uploads/test.jpg','/pairing']){
  assert.equal(await t.evaluate(async path=>(await fetch(path)).status,path),404)
 }
 const upload=(p,id,key)=>p.evaluate(async({id,key})=>{
    const c=document.createElement('canvas')
    const form=new FormData()
    form.append('image',await new Promise(resolve=>c.toBlob(resolve,'image/jpeg')),'img.jpg')
    for(const [k,v] of Object.entries({capture_source:'detector',person_count:'1',request_id:key,captured_ms:String(Date.now()),device_id:id}))form.append(k,v)
    const r=await fetch('/upload',{method:'POST',headers:{'X-Hawkeye-Mobile':'1'},body:form})
    return r.ok?await r.json():r.status
 },{id,key})
 const req='a'.repeat(32)
 assert.equal(await upload(t,second.id,req),403)
 const dup=await Promise.all([upload(u,second.id,req),upload(u,second.id,req)])
 assert.equal(dup[0].id,dup[1].id)
 assert.ok(dup.some(x=>x.duplicate)&&dup.some(x=>!x.duplicate))
 assert.equal(dup[0].rule.status,'alert')
 console.log('two devices, TLS, single-use code, ID guard, restricted routes, concurrent replay OK')
 await t.locator('#auto').uncheck()
 await t.locator('#start').click()
 await t.waitForFunction(()=>!document.querySelector('#snap').disabled)
 await t.waitForTimeout(350)
 await t.context().setOffline(true)
 const at=Date.now()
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
 await t.waitForTimeout(Math.max(100,60500-(Date.now()-at)))
 await a.reload()
 await a.waitForFunction(()=>document.getElementById('list').textContent.includes('离线'))
 console.log('offline >60s, stale heartbeat detected')
 await t.context().setOffline(false)
 await t.reload()
 for(let i=0;i<100 && await count();i++)await t.waitForTimeout(300)
 assert.equal(await count(),0)
 console.log('reloaded, all sent')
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
 assert.equal((await upload(u,second.id,'b'.repeat(32))).rule.status,'alert')
 assert.deepEqual(errors,[])
 console.log('revocation isolation PASS')
 }finally{await browser.close()}
})().catch(e=>{console.log(e.name,e.stack.split('\n').filter(l=>l.includes('mobile.cjs')).slice(-2));process.exitCode=1})
