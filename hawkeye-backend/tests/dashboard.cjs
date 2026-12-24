const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const url='http://127.0.0.1:18081'
;(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--disable-gpu','--no-proxy-server']})
 try{
  const page=await browser.newPage({viewport:{width:390,height:844}})
  await page.route('**/*',r=>r.request().url().startsWith(url+'/')?r.continue():r.abort())
  const anon=await page.request.get(url+'/api/events/history?id=1',{maxRedirects:0})
  assert.equal(anon.status(),302)
  assert.equal((await page.request.post(url+'/login',{data:{username:'testadmin',password:process.env.ADMIN_PASS}})).status(),200)
  await page.goto(url+'/manage')
  await page.evaluate(()=>switchTab('dash',false))
  await page.waitForFunction(()=>document.querySelector('#overview').textContent.includes('全部抓拍 22'))
  assert.equal(await page.locator('.he-week i').count(),7)
  assert.equal(await page.locator('#total-count').textContent(),'2')
  await page.locator('[data-history]').first().click()
  await page.waitForFunction(()=>document.querySelector('#he-log').textContent.includes('通知 · 跳过'))
  await page.locator('#he-log button').first().click()
  console.log('authenticated mobile-width dashboard and timeline PASS')
 } finally{await browser.close()}
})().catch(err=>{console.error(err.name,err.message.slice(0,180));process.exitCode=1})
