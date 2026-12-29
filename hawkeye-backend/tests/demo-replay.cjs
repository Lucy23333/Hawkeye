// Only the disposable Mac demo runs this. Reuse the five frame annotations
// through the normal detector upload route, without opening a camera.
const assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')
const {chromium}=require('playwright-core')
const {device,frames}=require('../cmd/dev/example.json')
const base='http://127.0.0.1:18081'

async function replay(){
  assert.equal(process.env.HAWKEYE_ADDR,'127.0.0.1:18081')
  assert.equal(process.env.HAWKEYE_AI_MODE,'off')
  assert.equal(process.env.DING_WEBHOOK,'')
  const work=process.env.TMPDIR
  assert.match(work||'',/^\/private\/tmp\/hk-suite\.[a-zA-Z0-9]{8}$/)
  assert.equal(process.cwd(),work+'/demo')
  assert.ok(process.env.HAWKEYE_DSN==='root@unix('+work+'/sql.sock)/hk_test_demo?parseTime=true&loc=UTC','requires disposable demo database')
  assert.deepEqual(frames.map(f=>f.boxes.length),[0,1,1,1,0])
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--disable-background-networking','--no-proxy-server']})
  try{
    const page=await browser.newPage()
    page.setDefaultTimeout(10000)
    await page.route('**/*',r=>r.request().url().startsWith(base+'/')?r.continue():r.abort())
    const client=page.request
    assert.equal((await client.post(base+'/login',{data:{username:'testadmin',password:process.env.ADMIN_PASS}})).status(),200)
    const events=async()=> (await (await client.get(base+'/api/events')).json()).events
    assert.equal((await events()).length,0)
    await page.goto(base+'/app')
    await page.locator('#live.online').waitFor()
    const ids=[]
    const start=Date.now()-frames.at(-1).ms
    for(const [index,{ms,boxes}] of frames.entries()){
      const jpeg=await page.evaluate(boxes=>{
        const canvas=document.createElement('canvas')
        canvas.width=640
        canvas.height=360
        const ctx=canvas.getContext('2d')
        ctx.fillStyle='#112536'
        ctx.fillRect(0,0,640,360)
        ctx.strokeStyle='#ffbe41'
        ctx.lineWidth=3
        for(const [l,t,r,b] of boxes)ctx.strokeRect(l,t,r-l,b-t)
        return canvas.toDataURL('image/jpeg').split(',')[1]
      },boxes)
      const buffer=Buffer.from(jpeg,'base64'),request_id=randomUUID().replaceAll('-','')
      const send=async()=>{
        const response=await client.post(base+'/upload',{headers:{'X-Device-Key':process.env.DEVICE_KEY},multipart:{
          device_id:device,request_id,captured_ms:String(start+ms),capture_source:'detector',person_count:String(boxes.length),
          image:{name:'demo.jpg',mimeType:'image/jpeg',buffer}
        }})
        assert.equal(response.status(),200)
        return response.json()
      }
      const ack=await send()
      assert.equal(ack.request_id,request_id)
      assert.equal(ack.duplicate,false)
      assert.equal(ack.rule.status,boxes.length?'alert':'clear')
      const photo=await client.get(base+'/uploads/'+encodeURIComponent(ack.filename))
      assert.equal(photo.status(),200)
      assert.ok(buffer.equals(await photo.body()))
      ids.push(ack.id)
      if(index===2){
        const retry=await send()
        assert.equal(retry.duplicate,true)
        assert.equal(retry.id,ack.id)
      }
      console.log(ms+' ms · '+boxes.length+' 个框 · '+ack.rule.status)
    }
    const rows=(await events()).reverse()
    assert.deepEqual(rows.map(e=>e.ID),ids)
    assert.equal(new Set(ids).size,5)
    assert.ok(rows.every(e=>e.AnalysisStatus==='skipped'))
    await page.locator('[data-history="'+ids[2]+'"]').click()
    const dialog=page.locator('#he-log')
    await dialog.getByRole('button',{name:'开始复核'}).click()
    await dialog.getByRole('button',{name:'有效并关闭'}).click()
    await dialog.getByText('人工复核 · 有效').first().waitFor()
    assert.deepEqual((await events()).filter(e=>e.Status==='closed').map(e=>e.ID),[ids[2]])
    console.log('五帧回放 PASS · 5 张原图一致 · 3 次预警 · 重试未新增记录 · 1 条复核关闭')
  }finally{await browser.close()}
}
replay().catch(error=>{console.error(error.message.slice(0,300));process.exitCode=1})
