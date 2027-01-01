// Exercise the standalone file with Chrome offline and a disposable profile.
const assert=require('node:assert/strict')
const {mkdtempSync,rmSync,writeFileSync,readFileSync}=require('node:fs')
const {tmpdir}=require('node:os')
const {join}=require('node:path')
const {pathToFileURL}=require('node:url')
const {chromium}=require('playwright-core')
const {spawnSync}=require('node:child_process')
const {createHash}=require('node:crypto')

async function exercise(dir,reader,writer){
  const {practice}=await import('./annotation-example.mjs')
  const {renderPage}=await import('./video-page.mjs')
  const {readDocuments}=await import('./material-check.mjs')
  const {run}=await import('./annotate.mjs')
  const base=join(dir,'private-source'),id=practice(base,writer)
  const docs=join(base,'manifest.json'),mp4=join(base,'fixture.mp4')
  const html=join(dir,'local.html'),url=pathToFileURL(html).href
  const source=renderPage(readDocuments([docs]),id,mp4,reader)
  assert.doesNotMatch(source,/private-source|"scene"|"split"|"authorization"|fixture\.mp4/)
  writeFileSync(html,source)
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args:['--disable-background-networking','--no-proxy-server']})
  try{
    const page=await browser.newPage({offline:true,viewport:{width:1240,height:840}})
    page.setDefaultTimeout(6000)
    const issues=[]
    page.on('pageerror',e=>issues.push(e.message.slice(0,100)))
    page.on('request',r=>{if(r.url()!==url&&!/^(data|blob):/.test(r.url()))issues.push('external request')})
    page.on('dialog',d=>d.accept())
    const el=id=>page.locator('#'+id)
    const click=id=>el(id).click()
    const text=id=>el(id).textContent()
    const wait=ms=>page.waitForFunction(t=>document.querySelector('#clock').textContent===t+' ms'&&
      !document.querySelector('#frame').hidden,ms)
    const jump=async ms=>{
      await el('seek').evaluate((slider,t)=>{
        slider.value=String(t)
        slider.dispatchEvent(new Event('input'))
      },ms)
      await wait(ms)
    }
    const save=async id=>{
      const [file]=await Promise.all([page.waitForEvent('download'),click(id)])
      return readFileSync(await file.path(),'utf8')
    }
    const upload=(id,contents)=>el(id).setInputFiles({name:'private.json',mimeType:'application/json',buffer:Buffer.from(contents)})
    const inside=async()=>el('frame').evaluate(c=>c.getContext('2d').getImageData(120,48,1,1).data[0]>180)
    await page.goto(url)
    assert.equal(await page.locator('.crest').getAttribute('width'),'35')
    assert.ok(await el('begin').isDisabled())
    await upload('file','wrong file')
    await page.getByText(/摘要不匹配/).waitFor()
    assert.ok(await el('frame').isHidden())
    await el('file').setInputFiles(mp4)
    await wait(0)
    await click('play')
    await wait(900)
    assert.equal(await text('play'),'播放')
    await click('negative')
    await click('todo')
    await wait(1000)
    assert.equal(await inside(),false)
    await click('forward')
    await wait(1100)
    assert.ok(await inside())
    await page.keyboard.press('i')
    for(const name of ['save','next','clip','end'])assert.ok(await el(name).isDisabled())
    await jump(4000)
    assert.equal(await inside(),false)
    await click('end')
    assert.match(await text('labels'),/短停/)
    assert.ok(await el('finish').isDisabled())
    const draft=await save('save')
    await page.reload()
    await el('file').setInputFiles(mp4)
    await wait(0)
    await upload('project',draft)
    await wait(4300)
    assert.equal(await text('progress'),'已标 2 / 4')
    const wrong=JSON.parse(draft)
    wrong.index.clips[0].endMs--
    await upload('project',JSON.stringify(wrong))
    await page.getByText(/原有记录已保留/).waitFor()
    assert.equal(await text('progress'),'已标 2 / 4')
    await jump(4500)
    await click('begin')
    await jump(7500)
    await click('end')
    assert.match(await text('title'),/应报 1 次/)
    await click('next')
    await wait(7800)
    for(const [a,b] of [[8000,11100],[11500,14800]]){
      await jump(a)
      await click('begin')
      await jump(b)
      await click('end')
    }
    assert.match(await text('title'),/应报 2 次/)
    const result=await save('finish')
    assert.deepEqual(JSON.parse(result).labels.map(l=>l.visits.map(v=>[v.enterMs,v.exitMs,v.shouldAlert])),
      [[],[[1100,4000,false]],[[4500,7500,true]],[[8000,11100,true],[11500,14800,true]]])
    const output=join(dir,'done.json')
    writeFileSync(output,result)
    assert.deepEqual(await run(['check',output,id,mp4,docs],{reader}),{clips:4,pending:0,empty:1,visits:4,expected:3})
    for(const width of [1240,375]){
      await page.setViewportSize({width,height:812})
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width)
    }
    await jump(9000)
    await click('begin')
    await jump(9500)
    await click('end')
    assert.match(await text('message'),/重叠/)
    await click('cancel')
    await click('clear')
    assert.ok(await el('finish').isDisabled())
    await jump(14800)
    await click('begin')
    await click('toEdge')
    assert.match(await text('labels'),/15000/)
    await page.locator('#labels .right').click()
    assert.ok(await el('finish').isDisabled())
    await page.evaluate(()=>{Date.now=()=>Date.parse('2100-01-01');document.dispatchEvent(new Event('visibilitychange'))})
    await page.getByText(/已到清理时间/).waitFor()
    assert.ok(await el('save').isDisabled())
    // A long third frame spans 200..400 ms. Seeking to 300 must keep
    // displaying that frame, and stepping once must jump directly to 400.
    const {example}=await import('./material-check.mjs')
    assert.equal(spawnSync(writer,[dir],{timeout:30000}).status,0)
    const short=join(dir,'fixture.mp4'),doc=example(),s=doc.batches[0].sources[0]
    s.sha256=createHash('sha256').update(readFileSync(short)).digest('hex')
    s.durationMs=1300
    s.clips=s.clips.slice(0,2).map((c,i)=>({...c,startMs:i?500:0,endMs:i?1300:500}))
    writeFileSync(html,renderPage([doc],s.id,short,reader))
    await page.reload()
    await el('file').setInputFiles(short)
    await wait(0)
    await el('seek').evaluate(slider=>{
      slider.value='300'
      slider.dispatchEvent(new Event('input'))
    })
    await wait(200)
    await click('forward')
    await wait(400)
    assert.ok(await el('forward').isDisabled())
    await click('next')
    await wait(500)
    assert.ok(await el('back').isDisabled())
    assert.deepEqual(issues,[])
    console.log('Offline annotation PASS: local MP4, frame boundaries, draft, restore, CLI, expiry and narrow layout')
  }finally{await browser.close()}
}

async function main(){
  const {compile}=await import('./video-import.mjs')
  const dir=mkdtempSync(join(tmpdir(),'hk-annotation-'))
  try{await exercise(dir,compile(dir,'VideoReader'),compile(dir,'VideoFixture'))}
  finally{rmSync(dir,{recursive:true,force:true})}
}
main().catch(error=>{console.error(error);process.exitCode=1})
