// Disposable cloud exercise only. The source serves two different generated
// scenes, then stalls mid-frame until the relay cancels its connection.
const http = require('node:http')
const {spawn} = require('node:child_process')
const {once} = require('node:events')
const assert = require('node:assert/strict')
const {chromium} = require('playwright-core')
const url = 'http://127.0.0.1:18081'
const selector = '[data-device-id="FEED-LAB"].device-card'

async function exercise(page) {
  await page.route('**/*', r => r.request().url().startsWith(url+'/') ? r.continue() : r.abort())
  assert.equal((await page.request.post(url+'/login',{data:{username:'testadmin',password:process.env.ADMIN_PASS}})).status(),200)
  await page.goto(url+'/manage')
  await page.waitForFunction(()=>typeof fetchDevices==='function')
  const frames = (await page.evaluate(()=>[160,224].map(width=>{
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = 120
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = width===160?'navy':'green'
    ctx.fillRect(0,0,width,120)
    return canvas.toDataURL('image/jpeg').split(',')[1]
  }))).map(s=>Buffer.from(s,'base64'))
  let phase = 0, connections = 0, leaked = false
  const source = http.createServer((req,res)=>{
    connections++
    if (req.headers['x-device-key']) leaked = true
    res.writeHead(200,{'Content-Type':'multipart/x-mixed-replace; boundary=lab'})
    res.write('--lab\r\n')
    const loop = setInterval(()=>{
      res.write('Content-Type: image/jpeg\r\n\r\n')
      if (phase===1) {
        clearInterval(loop)
        res.write('partial')
        return
      }
      res.write(frames[phase===0?0:1])
      res.write('\r\n--lab\r\n')
    },250)
    res.on('close',()=>clearInterval(loop))
  })
  source.listen(0,'127.0.0.1')
  await once(source,'listening')
  const relay = spawn('./relay',[],{stdio:'inherit',env:{
    HAWKEYE_MJPEG_URL:'http://127.0.0.1:'+source.address().port+'/scene',
    HAWKEYE_RELAY_TARGET:url,HAWKEYE_RELAY_ID:'FEED-LAB',HAWKEYE_RELAY_KEY:process.env.DEVICE_KEY
  }})
  const exit = once(relay,'exit')
  try {
    const live = width => page.waitForFunction(({selector,width})=>{
      const card = document.querySelector(selector)
      const img = card?.querySelector('img')
      return card?.querySelector('.live-tag').textContent==='预览在线' && img && !img.hidden && img.naturalWidth===width
    },{selector,width},{timeout:35000})
    await live(160)
    phase = 1
    const start = Date.now()
    await page.waitForFunction(s=>{
      const card = document.querySelector(s)
      return card?.querySelector('.live-tag').textContent==='视频源离线' && !card.querySelector('img').hasAttribute('src')
    },selector,{timeout:20000})
    const offline = Date.now()-start
    phase = 2
    await live(224)
    assert.ok(connections>=2)
    assert.equal(leaked,false)
    await page.route(url+'/api/devices',r=>r.fulfill({status:503,body:'unavailable'}))
    await page.waitForFunction(()=>document.querySelector('#preview-summary').textContent.includes('无法获取'))
    assert.equal(await page.locator(selector).count(),0)
    console.log('Relay PASS: preview 160px, offline in %dms, recovered 224px, %d connections, status failure cleared',offline,connections)
  } finally {
    relay.kill()
    source.close()
    source.closeAllConnections()
    await exit
  }
}

;(async()=>{
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--disable-gpu','--no-proxy-server']})
  try { await exercise(await browser.newPage({viewport:{width:390,height:844}})) }
  finally { await browser.close() }
})().catch(err=>{console.error(err.name,err.message.slice(0,250));process.exitCode=1})
