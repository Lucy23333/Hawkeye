// Run with Node and an installed Chrome. Only the actual IndexedDB queue is
// under test; receipts are synthetic and no camera or Hawkeye instance is used.
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'

async function exercise(){
  const {outbox,queueName}=await import('/outbox.mjs')
  const check=(ok,message)=>{if(!ok)throw Error(message)}
  const result=req=>new Promise((resolve,reject)=>{
    req.onsuccess=()=>resolve(req.result)
    req.onerror=()=>reject(req.error)
  })
  for(const [account,id] of [['test','WEB-TEST'],[null,'MOB-TEST']]){
    const req=indexedDB.open(queueName(account,id),1)
    req.onupgradeneeded=()=>req.result.createObjectStore('frames',{autoIncrement:true})
    const db=await result(req)
    const read=()=>result(db.transaction('frames').objectStore('frames').getAll())
    const record={kind:'manual',captured:Date.now()}
    const image=new Blob([new Uint8Array([1,2,3])],{type:'image/jpeg'})
    const bytes=await image.arrayBuffer()
    const tx=db.transaction('frames','readwrite')
    const store=tx.objectStore('frames')
    store.add({...record,key:'a'.repeat(32)}) // missing image
    store.add({...record,key:'b'.repeat(32),blob:image}) // original phone format
    store.add({...record,key:'c'.repeat(32),blob:{data:bytes,size:4,type:image.type}})
    store.add({...record,key:'d'.repeat(32),blob:{data:bytes,size:3,type:image.type}})
    // Backoff includes fractional jitter. Discarding damaged rows must keep this one.
    store.add({...record,key:'e'.repeat(32),blob:image,next:Date.now()+60000.5})
    await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error)})

    const sent=[],saved=[]
    let status='',held=0
    const queue=await outbox({account,id,
      report(message,n,h){status=message;held=h},
      onSaved(ack){saved.push(ack.request_id)},
      async send({key,blob}){
        sent.push([key,blob.type,...new Uint8Array(await blob.arrayBuffer())])
        return {status:200,ack:{id:sent.length,request_id:key,rule:{}}}
      }
    })
    const wait=async condition=>{
      for(let i=0;i<150;i++){
        if(condition())return
        await new Promise(r=>setTimeout(r,20))
      }
      throw Error(id+' timed out: '+status+' sent='+sent.length+' saved='+saved.length)
    }
    await wait(()=>status.includes('损坏')||status.includes('暂时无法读取'))
    check(held===2,id+' should isolate two bad rows: '+status)
    await queue.enqueue({...record,blob:image})
    await wait(()=>saved.length===3&&queue.stats.count===3)
    check(sent.length===3&&sent.every(([key,type,...data])=>
      saved.includes(key)&&type===image.type&&data.join()==='1,2,3'),id+' changed bytes or resent')
    check(saved.includes('b'.repeat(32))&&saved.includes('d'.repeat(32)),id+' changed ID')
    const rows=await read()
    check(rows.length===3&&!rows[0].blob&&rows[1].blob.size===4,id+' lost original rows')
    await queue.discard(true)
    await wait(()=>queue.stats.count===1&&held===0)
    const remaining=await read()
    check(remaining.length===1&&remaining[0].key==='e'.repeat(32),id+' discarded a retry')
    db.close()
  }
}

test('Chrome IndexedDB isolates broken captures and keeps accepting new ones',async()=>{
  const chrome=process.env.CHROME_BIN||(process.platform==='darwin'
    ?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'google-chrome')
  const source=await readFile(new URL('../web/vision/outbox.mjs',import.meta.url))
  const {promise,resolve,reject}=Promise.withResolvers()
  const server=createServer((req,res)=>{
    if(req.url==='/outbox.mjs')return res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'}).end(source)
    if(req.url==='/')return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(
      `<script type="module">(${exercise})().then(()=>fetch('/pass'),e=>fetch('/fail',{method:'POST',body:String(e)}))</script>`)
    if(req.url==='/pass')resolve()
    if(req.url==='/fail'){
      let message=''
      req.on('data',data=>{message+=data})
      req.on('end',()=>reject(Error(message)))
    }
    res.writeHead(204).end()
  })
  const profile=await mkdtemp(join(tmpdir(),'hawkeye-chrome-'))
  let child,closed,timer
  try{
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    child=spawn(chrome,['--headless','--disable-background-networking','--no-first-run',
      '--no-proxy-server','--user-data-dir='+profile,'http://127.0.0.1:'+server.address().port+'/'],{stdio:'ignore'})
    closed=new Promise(done=>child.once('close',done))
    child.once('error',reject)
    child.once('exit',()=>reject(Error('Chrome exited before the test completed')))
    timer=setTimeout(()=>reject(Error('Chrome test timed out')),20000)
    await promise
  }finally{
    clearTimeout(timer)
    child?.kill()
    server.close()
    server.closeAllConnections()
    await closed
    await rm(profile,{recursive:true,force:true,maxRetries:3})
  }
})
