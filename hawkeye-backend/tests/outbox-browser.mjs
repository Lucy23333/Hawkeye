// Synthetic receipts, real IndexedDB. No camera or Hawkeye instance required.
import {readFile} from 'node:fs/promises'
import {runChrome} from './chrome.mjs'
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
    // Admission rejects the synthetic size before any large allocation or write.
    try{await queue.enqueue({...record,blob:{size:65*1024*1024}})}catch{}
    check(queue.diagnostics.missed===1&&queue.diagnostics.pending===1,'missed write diagnostics')
    db.close()
  }
}

test('Chrome IndexedDB isolates broken captures and keeps accepting new ones',async()=>{
  const source=await readFile(new URL('../web/vision/outbox.mjs',import.meta.url))
  await runChrome('<body></body>',new Map([['/outbox.mjs',source]]),exercise)
})

async function race(){
  const {outbox,queueName,NotStoredError}=await import('/outbox.mjs')
  const check=(ok,message)=>{if(!ok)throw Error(message)}
  Object.defineProperty(navigator,'onLine',{value:false})
  const account='synthetic',id='RACE'
  const open=indexedDB.open(queueName(account,id),1)
  open.onupgradeneeded=()=>open.result.createObjectStore('frames',{autoIncrement:true})
  const read=req=>new Promise((resolve,reject)=>{
    req.onsuccess=()=>resolve(req.result)
    req.onerror=()=>reject(req.error)
  })
  const db=await read(open)
  const record={kind:'manual',captured:Date.now(),blob:new Blob(['abc'],{type:'image/jpeg'})}
  const tx=db.transaction('frames','readwrite')
  for(let i=1;i<=49;i++)tx.objectStore('frames').add({...record,key:i.toString(16).padStart(32,'0')})
  await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error)})
  const options={account,id,report(){}}
  const first=await outbox(options),second=await outbox(options)
  const results=await Promise.allSettled([first.enqueue(record),second.enqueue(record)])
  const failures=results.filter(r=>r.status==='rejected')
  check(failures.length===1&&failures[0].reason instanceof NotStoredError&&failures[0].reason.reason==='capacity','last slot race')
  const rows=await read(db.transaction('frames').objectStore('frames').getAll())
  check(rows.length===50&&new Set(rows.map(r=>r.key)).size===50,'overflow or overwrite')
  check(first.diagnostics.missed+second.diagnostics.missed===1,'incorrect failure count')
  db.close()

  // Throw only after a committed insert. This must never be a write failure.
  let fail=true
  const queue=await outbox({...options,id:'REPORT',report(_,count){
    if(count&&fail){fail=false;throw Error('report failed')}
  }})
  let error
  try{await queue.enqueue(record)}catch(e){error=e}
  check(error?.message==='report failed'&&!(error instanceof NotStoredError),'false write failure')
  check(queue.diagnostics.missed===0&&queue.diagnostics.pending===1,'lost committed row')
}

test('Chrome serializes two writers at 49/50 and separates post-commit errors',async()=>{
  const source=await readFile(new URL('../web/vision/outbox.mjs',import.meta.url))
  await runChrome('<body></body>',new Map([['/outbox.mjs',source]]),race)
})
