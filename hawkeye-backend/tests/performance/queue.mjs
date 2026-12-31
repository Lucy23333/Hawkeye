// Disposable Mac fixture only. Synthetic detector boxes, real canvas, IndexedDB and receipts.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {appendFile,writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {cameraContext,checkFixture,loginCamera,openCamera,origin,queuedEvidence} from './monitor-browser.mjs'
import {createRun} from './output.mjs'
import {capacity} from '../../web/vision/outbox.mjs'

const {chromium}=createRequire(import.meta.url)('playwright-core')
const columns=['step','now','accepted','pending','queuedBytes','pressure','held','awaiting','retrying',
  'uncertain','enqueued','confirmed','missed','lastMissedMs','lastMissedReason','uploads','previews']
const expected=[]

async function prepare(page,kind){
  if(kind==='abort')await page.locator('#tracking').check()
  await page.evaluate(kind=>{
    window.Worker=class {
      constructor(){queueMicrotask(()=>this.onmessage({data:{ready:true}}))}
      postMessage(){
        const boxes=window.person?[{x:400,y:230,w:100,h:200,score:.95}]:[]
        queueMicrotask(()=>this.onmessage({data:{boxes}}))
      }
      terminate(){}
    }
    if(kind==='full')window.setOnline(false)
    if(kind==='reserve')navigator.storage.estimate=async()=>({usage:100,quota:110})
    if(kind==='abort'){
      const add=IDBObjectStore.prototype.add
      IDBObjectStore.prototype.add=function(row){
        const request=add.call(this,row)
        if(this.name==='frames'){
          IDBObjectStore.prototype.add=add
          this.transaction.abort()
        }
        return request
      }
    }
  },kind)
}

async function run(browser,kind){
  const device='QUEUE-'+kind.toUpperCase()
  const context=await cameraContext(browser)
  const {dir,save}=await createRun('queue-'+kind,{kind,chrome:browser.version(),capacity,
    go:process.env.HAWKEYE_MONITOR_GO,mysql:process.env.HAWKEYE_MONITOR_MYSQL,
    detector:'synthetic boxes',tracking:kind==='abort',targetHz:2,cooldownMs:5000})
  const file=join(dir,'events.csv')
  await save('events.csv',columns.join(',')+'\n')
  try{
    await loginCamera(context)
    const camera=await openCamera(context,device,page=>prepare(page,kind))
    let uploads=0,previews=0,original
    const replies=[],errors=[]
    camera.on('pageerror',e=>errors.push(e.message))
    camera.on('request',r=>{
      if(r.url()===origin+'/upload')uploads++
      if(r.url()===origin+'/api/preview')previews++
    })
    camera.on('response',r=>{if(r.url()===origin+'/upload'&&r.ok())replies.push(r)})
    const wait=(key,value)=>camera.waitForFunction(([key,value])=>window.snapshot()[key]===value,[key,value])
    async function record(step){
      const row={step,...await camera.evaluate(()=>window.snapshot()),uploads,previews}
      await appendFile(file,columns.map(k=>row[k]??'').join(',')+'\n',{flush:true})
      assert.equal(row.pending,row.held+row.awaiting)
      assert.ok(row.uncertain<=row.retrying&&row.retrying<=row.awaiting)
      return row
    }
    const first=await record('baseline')
    assert.equal(first.pending,0)
    let retained=[],failed
    if(kind==='full'){
      for(let i=1;i<=capacity.count;i++){
        await camera.locator('#snap').click()
        await wait('pending',i)
        if([44,45,50].includes(i)){
          const s=await record('offline_'+i)
          assert.equal(s.pressure,i===44?'normal':i===45?'near':'full')
          if(i===45){
            assert.match(await camera.locator('#sync').textContent(),/接近上限/)
            await camera.locator('#preview').check()
            await camera.waitForFunction(()=>document.querySelector('#network').textContent.includes('暂停预览'))
          }
        }
      }
      retained=await queuedEvidence(camera)
      assert.equal(retained.length,50)
    }else if(kind==='lost'){
      await camera.route(origin+'/upload',async route=>{
        const response=await route.fetch()
        original=await response.json()
        await route.abort()
      },{times:1})
    }else if(kind==='held'){
      await camera.route(origin+'/upload',r=>r.fulfill({status:409}),{times:1})
    }
    await camera.evaluate(()=>{window.person=true})
    if(['full','reserve','abort'].includes(kind)){
      await wait('missed',1)
      failed=await record('not_stored')
      assert.equal(failed.lastMissedReason,({full:'capacity',reserve:'reserve',abort:'write'})[kind])
      assert.ok(failed.lastMissedMs>=first.now&&failed.lastMissedMs<=failed.now)
      assert.equal(uploads,0)
      assert.deepEqual(await queuedEvidence(camera),retained)
      if(kind==='full'){
        assert.equal(previews,0)
        await camera.evaluate(()=>window.setOnline(true))
      }
      if(kind==='reserve')await camera.evaluate(()=>{delete navigator.storage.estimate})
    }else if(kind==='lost'){
      await wait('retrying',1)
      const lost=await record('lost_reply')
      assert.equal(lost.missed,0)
      assert.equal(lost.confirmed,0)
      assert.equal(lost.uncertain,1)
      retained=await queuedEvidence(camera)
      assert.equal(retained.length,1)
      assert.equal(retained[0].key,original.request_id)
    }else if(kind==='held'){
      await wait('held',1)
      const held=await record('conflict')
      assert.equal(held.awaiting,0)
      assert.equal(held.confirmed,0)
      assert.equal(held.missed,0)
      await sleep(5700)
      assert.equal((await queuedEvidence(camera)).length,1)
      assert.equal(uploads,1)
      camera.once('dialog',d=>d.accept())
      await camera.locator('#clearHeld').click()
    }
    const count=kind==='full'?51:kind==='held'?0:1
    await wait('confirmed',count)
    await wait('pending',0)
    const recovered=await record('drained')
    if(kind==='full')assert.ok(previews>0)
    if(kind==='lost')await sleep(5500)
    else await sleep(1200)
    const final=await record('stable')
    assert.equal(final.confirmed,count)
    assert.equal(final.enqueued,count+Number(kind==='held'))
    assert.equal(final.pressure,'normal')
    assert.equal(final.pending,0)
    assert.equal(final.missed,failed?1:0)
    assert.equal(final.queuedBytes,0)
    assert.deepEqual(await queuedEvidence(camera),[])
    assert.ok(final.accepted>recovered.accepted)
    assert.equal(uploads,count+Number(kind==='lost'||kind==='held'))
    assert.equal(replies.length,count)
    const receipts=await Promise.all(replies.map(r=>r.json()))
    for(const [i,r] of receipts.entries()){
      assert.equal(r.duplicate,kind==='lost')
      assert.match(r.request_id,/^[a-f0-9]{32}$/)
      assert.ok(r.id>0&&r.rule.captured_ms>0)
      if(original)assert.equal(r.id,original.id)
      if(i<retained.length){
        const photo=await context.request.get(origin+'/uploads/'+encodeURIComponent(r.filename),{maxRedirects:0})
        assert.equal(photo.status(),200)
        assert.deepEqual({key:r.request_id,captured:r.rule.captured_ms,
          sha256:createHash('sha256').update(await photo.body()).digest('hex')},retained[i])
      }
      expected.push([device,r.id,r.request_id,r.rule.captured_ms].join('\t'))
    }
    if(failed){
      const replacement=receipts.at(-1)
      // Track samples round the frame clock to a millisecond. Allow clock quantization.
      assert.ok(replacement.rule.captured_ms>=failed.lastMissedMs+4998)
      assert.ok(replacement.rule.captured_ms<=failed.lastMissedMs+12000)
      assert.equal(replacement.rule.status,'alert')
      if(kind==='abort')assert.equal(replacement.rule.observation.track.track_id,1)
    }
    assert.deepEqual(errors,[])
    const summary={kind,uploads,enqueued:final.enqueued,confirmed:count,missed:final.missed,verifiedOriginals:retained.length,
      pending:final.pending,manualDiscards:Number(kind==='held'),duplicateReceipts:Number(kind==='lost'),
      replacementDelayMs:failed?receipts.at(-1).rule.captured_ms-failed.lastMissedMs:null}
    await save('summary.json',JSON.stringify(summary,null,2)+'\n')
    console.log('Queue',kind,'PASS',summary)
  }finally{await context.close()}
}

await checkFixture()
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--disable-background-networking','--no-proxy-server']})
try{
  for(const kind of ['normal','reserve','abort','full','lost','held'])await run(browser,kind)
  await writeFile('expected.tsv',expected.join('\n')+'\n',{flag:'wx'})
}finally{await browser.close()}
