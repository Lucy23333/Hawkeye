// Disposable database only. Add a new synthetic image, never select an existing event for deletion.
const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const url='http://127.0.0.1:18081'
;(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--disable-gpu','--no-proxy-server']})
 try{
  const page=await browser.newPage({viewport:{width:390,height:844}})
  page.setDefaultTimeout(9000)
  await page.route('**/*',r=>r.request().url().startsWith(url+'/')?r.continue():r.abort())
  const client=page.request
  assert.equal((await client.post(url+'/delete',{maxRedirects:0})).status(),302)
  assert.equal((await client.post(url+'/login',{data:{username:'testadmin',password:process.env.ADMIN_PASS}})).status(),200)
  // End the first stream cleanly. A real EventSource then reconnects, and
  // the desk must backfill a capture that had no live notification.
  let disconnected=true
  await page.route('**/api/events/subscribe', route=>disconnected
    ?route.fulfill({contentType:'text/event-stream',body:'retry: 400\n: ready\n\n'})
    :route.continue())
  await page.goto(url+'/app')
  await page.locator('#startWatch').click()
  await page.frameLocator('iframe').locator('#start').waitFor()
  assert(await page.frameLocator('iframe').locator('#auto').isChecked())
  await page.locator('#stopWatch').click()
  assert(await page.evaluate(()=>document.body.scrollWidth<=innerWidth))
  const picture=await page.evaluate(()=>document.createElement('canvas').toDataURL('image/jpeg').split(',')[1])
  const res=await client.post(url+'/upload',{headers:{Accept:'application/json','X-Device-Key':process.env.DEVICE_KEY},
    multipart:{device_id:'P0-QA',capture_source:'manual',image:{name:'qa.jpg',mimeType:'image/jpeg',buffer:Buffer.from(picture,'base64')}}})
  assert.equal(res.status(),200)
  const {id}=await res.json()
  assert(Number.isInteger(id))
  disconnected=false
  await page.waitForFunction(()=>document.querySelector('#live').textContent.includes('预警已连接'))
  const card=page.locator('[data-event="'+id+'"]')
  await card.waitFor()
  assert.match(await card.innerText(),/P0-QA/)
  const photo=await card.locator('img').getAttribute('src')
  const endpoint=url+'/delete?id='+id+'&filename='+photo.split('/').pop()
  assert.equal((await client.post(endpoint)).status(),403)
  const button=card.locator('.danger')
  page.once('dialog',d=>d.dismiss())
  await button.click()
  assert.equal((await client.get(url+photo)).status(),200)
  await page.route('**/delete?*',r=>r.fulfill({status:503,body:'unavailable'}))
  page.once('dialog',d=>d.accept())
  await button.click()
  await page.getByText(/未确认删除/).waitFor()
  assert(await card.isVisible())
  await page.unroute('**/delete?*')
  page.once('dialog',d=>d.accept())
  await button.click()
  await page.getByText('已删除抓拍 #'+id).waitFor()
  await page.reload()
  await page.locator('article').first().waitFor()
  assert.equal(await card.count(),0)
  assert.equal((await client.get(url+photo)).status(),404)
  console.log('P0 dashboard, SSE backfill, camera pane, cancel, CSRF, 503, single delete and reload PASS')
 }finally{await browser.close()}
})().catch(e=>{console.error(e.message.slice(0,350));process.exitCode=1})
