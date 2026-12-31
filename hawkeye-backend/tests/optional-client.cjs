// Disposable CI only. Emulate the WPF HTTP contract, not its UI or native code.
// No Windows host, camera, runtime installation or external service required.
const assert=require('node:assert/strict')
const {request}=require('playwright-core')
const {randomBytes}=require('node:crypto')
const baseURL='http://127.0.0.1:18081'
const device_id='OPTIONAL-WIN-CI'
;(async()=>{
  assert.equal(process.env.HAWKEYE_ADDR,'127.0.0.1:18081')
  assert.equal(process.env.HAWKEYE_ACCESS_CONTROL,'1')
  assert.match(process.env.HAWKEYE_DSN?.split('?')[0].split('/').at(-1)||'',/^(stage_ci|hk_test_\w+)$/)
  const admin=await request.newContext({baseURL,maxRedirects:0})
  const device=await request.newContext({baseURL,maxRedirects:0})
  try{
    assert.equal((await admin.post('/login',{data:{username:'testadmin',password:process.env.ADMIN_PASS}})).status(),200)
    const csrf=(await admin.storageState()).cookies.find(c=>c.name==='csrf').value
    const headers={'X-CSRF-Token':csrf}
    const status=async()=> (await (await admin.get('/api/devices')).json()).find(d=>d.id===device_id)?.health
    const action=async action=>admin.post('/api/access/devices',{headers,data:{action,id:device_id,ttl_seconds:300}})
    assert.equal(await status(),undefined)
    const key=(await (await action('issue')).json()).key
    assert.ok(key)
    const auth={'X-Device-Key':key}
    const now=Date.now()
    const beat=queue_length=>device.post('/api/heartbeat',{headers:auth,data:{
      device_id,state:'active',queue_length,oldest_ms:queue_length?now:0,last_frame_ms:now,last_inference_ms:now
    }})
    // Small synthetic PNG. Same request, timestamps and bytes on retry.
    const image={name:'capture.jpg',mimeType:'application/octet-stream',
      buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')}
    const evidence={device_id,request_id:randomBytes(16).toString('hex'),captured_ms:String(now),capture_source:'detector',person_count:'1',image}
    const send=async(client,headers,multipart)=>{
      const res=await client.post('/upload',{headers,multipart})
      assert.equal(res.status(),200)
      const ack=await res.json()
      assert.ok(ack.id>0)
      assert.equal(ack.request_id,multipart.request_id)
      return ack
    }
    const web=()=>send(admin,headers,{...evidence,device_id:'OPTIONAL-WEB-CI'})
    const first=await web()
    assert.equal((await beat(1)).status(),204)
    const accepted=await send(device,auth,evidence)
    assert.notEqual(accepted.id,first.id)
    if(process.env.HAWKEYE_TEST_DISCONNECT==='1'){
      await new Promise(done=>setTimeout(done,62000))
      const h=await status()
      assert.equal(h.state,'offline')
      assert.equal(h.queue_length,1)
      assert.equal((await (await admin.get('/health')).json()).status,'ok')
      console.log('Optional client offline after 62s, service healthy')
    }
    assert.equal((await web()).id,first.id)
    const offline=await send(admin,headers,{...evidence,device_id:'OPTIONAL-WEB-CI',request_id:randomBytes(16).toString('hex')})
    assert.notEqual(offline.id,first.id)
    const retry=await send(device,auth,evidence)
    assert.equal(retry.id,accepted.id)
    assert.equal(retry.duplicate,true)
    assert.deepEqual(retry.rule,accepted.rule)
    if(process.env.HAWKEYE_TEST_DISCONNECT==='1'){
      assert.equal(offline.rule.clock_status,'late_or_slow')
      assert.equal(offline.rule.delayed,true)
      assert.equal(offline.rule.status,'alert')
      assert.match(offline.rule.reason,/迟到补传/)
    }
    assert.equal((await beat(0)).status(),204)
    const h=await status()
    assert.equal(h.state,'active')
    assert.equal(h.queue_length,0)
    assert.equal((await action('revoke')).status(),204)
    assert.equal((await beat(0)).status(),401)
    const after=await send(admin,headers,{...evidence,device_id:'OPTIONAL-WEB-CI',request_id:randomBytes(16).toString('hex')})
    assert.notEqual(after.id,first.id)
    console.log('Optional client attach, isolated receipts, replay, detach and independent web uploads PASS')
  }finally{await admin.dispose();await device.dispose()}
})().catch(e=>{console.error(e.message.slice(0,160),e.stack.split('\n').filter(l=>l.includes('optional-client.cjs')));process.exitCode=1})
