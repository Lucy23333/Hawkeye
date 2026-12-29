// Disposable CI database only. All video comes from a synthetic canvas.
const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const url='http://127.0.0.1:18081'
const device='WEB-QUEUE-CI'

;(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,
    args:['--no-proxy-server','--disable-background-networking','--disable-gpu']})
  try{
    const p=await browser.newPage({viewport:{width:390,height:844}})
    const errors=[]
    p.on('pageerror',e=>errors.push(e.message))
    p.setDefaultTimeout(15000)
    await p.route('**/*',r=>r.request().url().startsWith(url+'/')?r.continue():r.abort())
    await p.addInitScript(()=>{
      if(location.href==='about:blank')return
      navigator.mediaDevices.getUserMedia=async()=>{
        const c=document.createElement('canvas')
        setInterval(()=>c.getContext('2d').fillRect(0,0,100,120),80)
        return c.captureStream(10)
      }
    })
    assert.equal((await p.request.post(url+'/login',{data:{username:'testadmin',password:process.env.ADMIN_PASS}})).status(),200)
    const session=await (await p.request.get(url+'/api/session')).json()
    assert.equal(session.receipts,true)
    const captures=async()=>{
      const data=await (await p.request.get(url+'/api/events?device_id='+device)).json()
      return data.events.filter(e=>e.DeviceID===device)
    }
    const count=()=>p.evaluate(({account,device})=>new Promise((resolve,reject)=>{
      const open=indexedDB.open('hawkeye-browser-'+JSON.stringify([account,device]))
      open.onsuccess=()=>{
        const op=open.result.transaction('frames').objectStore('frames').count()
        op.onsuccess=()=>{open.result.close();resolve(op.result)}
        op.onerror=()=>reject(op.error)
      }
      open.onerror=()=>reject(open.error)
    }),{account:session.account,device})
    const wait=text=>p.waitForFunction(text=>document.getElementById('sync').textContent.includes(text),text)
    const start=async()=>{
      await p.locator('#auto').uncheck()
      await p.locator('#start').click()
      await p.waitForFunction(()=>document.querySelector('video').readyState>=2)
    }
    const snap=async()=>{
      await p.locator('#snap').click()
      await p.waitForFunction(()=>!document.getElementById('snap').disabled)
    }
    const camera=url+'/camera?id='+device
    await p.goto(camera)
    await wait('本机无待传')
    await start()
    let received
    let ack
    const submitted=new Promise(resolve=>{received=resolve})
    await p.route(url+'/upload',async route=>{
      if(ack)return route.abort()
      const response=await route.fetch()
      ack=await response.json()
      await route.abort()
      received()
    })
    await snap()
    await submitted
    assert.ok(Number.isInteger(ack.id))
    assert.match(ack.request_id,/^[0-9a-f]{32}$/)
    assert.equal(await count(),1)
    await p.unroute(url+'/upload')
    const confirmed=p.waitForResponse(url+'/upload')
    await p.reload()
    const retry=await (await confirmed).json()
    assert.equal(retry.duplicate,true)
    assert.equal(retry.id,ack.id)
    assert.equal(retry.request_id,ack.request_id)
    await wait('本机无待传')
    assert.equal(await count(),0)
    assert.deepEqual((await captures()).map(e=>e.ID),[ack.id])
    console.log('web committed capture lost response, reload and same-ID recovery PASS')

    await start()
    await p.context().setOffline(true)
    await snap()
    // Simulate a storage engine that aborts Blob writes but accepts raw bytes.
    // Keep a normal capture in the same queue to exercise mixed records.
    await p.evaluate(()=>{
      const add=IDBObjectStore.prototype.add
      IDBObjectStore.prototype.add=function(row){
        if(this.name==='frames' && row.blob instanceof Blob){
          window.failedKey=row.key
          const tx=this.transaction
          Object.defineProperty(tx,'error',{value:new DOMException('Blob write failed','UnknownError')})
          tx.abort()
          return
        }
        return add.call(this,row)
      }
    })
    await snap()
    const failedKey=await p.evaluate(()=>window.failedKey)
    assert.match(failedKey,/^[0-9a-f]{32}$/)
    assert.equal(await count(),2)
    await p.goto('about:blank')
    await p.context().setOffline(false)
    const recovered=p.waitForResponse(async r=>r.url()===url+'/upload' && r.ok() &&
      (await r.json()).request_id===failedKey)
    await p.goto(camera)
    await recovered
    await wait('本机无待传')
    assert.equal((await captures()).length,3)
    console.log('web mixed queue recovers a failed Blob write with the original request ID PASS')

    await start()
    await p.route(url+'/upload',r=>r.fulfill({status:409}),{times:1})
    await snap()
    await wait('编号与内容冲突')
    await snap()
    await p.waitForFunction(()=>document.getElementById('notice').textContent.startsWith('最近记录'))
    assert.equal(await count(),1)
    assert.equal((await captures()).length,4)
    p.once('dialog',d=>d.accept())
    await p.locator('#clearHeld').click()
    await wait('本机无待传')
    await p.route(url+'/upload',r=>r.fulfill({status:410}),{times:1})
    await snap()
    await wait('原事件已删除')
    await p.reload()
    await wait('原事件已删除')
    assert.equal(await count(),1)
    assert.equal((await captures()).length,4)
    await p.goto(url+'/camera?id='+device+'-OTHER')
    await wait('本机无待传')
    assert.equal(await count(),1)
    await p.route(url+'/api/session',r=>r.fulfill({json:{...session,account:'another'}}),{times:1})
    await p.goto(camera)
    await wait('本机无待传')
    assert.equal(await count(),1)
    await p.reload()
    await wait('原事件已删除')
    await start()
    await p.evaluate(()=>navigator.storage.estimate=async()=>({usage:100,quota:110}))
    await snap()
    await wait('本页未保存 1 张')
    assert.match(await p.locator('#notice').textContent(),/空间不足/)
    assert.equal(await count(),1)
    await p.evaluate(()=>delete navigator.storage.estimate)
    await p.route(url+'/upload',r=>r.fulfill({status:401}),{times:1})
    await p.locator('#snap').click()
    await wait('授权失效')
    assert.equal(await count(),2)
    assert.equal(await p.locator('#start').isDisabled(),true)
    assert.equal((await captures()).length,4)
    console.log('account change, quota reserve and authorization pause PASS')
    assert.deepEqual(errors,[])
    console.log('web offline multiple, held conflict, deleted tombstone and device isolation PASS')
  }finally{await browser.close()}
})().catch(e=>{console.error(e.name,e.message.slice(0,400),e.stack.split('\n').filter(x=>x.includes('browser-queue.cjs')).slice(-2));process.exitCode=1})
