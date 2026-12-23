// Only paired phones use durable storage. Each binding has its own database.
function openQueue(id) {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open('hawkeye-'+id,1)
    request.onupgradeneeded=()=>request.result.createObjectStore('frames',{autoIncrement:true})
    request.onsuccess=()=>resolve(request.result)
    request.onerror=()=>reject(request.error)
  })
}

function transaction(db,fn) {
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('frames','readwrite')
    const store=tx.objectStore('frames')
    let result
    tx.oncomplete=()=>resolve(result)
    tx.onabort=()=>reject(Error('本机存储不足或待传已满'))
    fn(store,value=>{result=value})
  })
}

export function outbox(id,send,onSaved,denied) {
  const db=openQueue(id)
  const label=document.getElementById('sync'),discard=document.getElementById('discard')
  let running=false, retry, stopped=false, delay=1000
  const update=n=>{
    label.textContent=n?'本机待传 '+n+' 张':'本机无待传照片'
    discard.hidden=!n
  }
  async function flush() {
    if(running||stopped)return
    running=true
    clearTimeout(retry)
    retry=null
    try {
      const queue=await db
      while(true){
        const item=await transaction(queue,(s,done)=>{
          s.count().onsuccess=e=>update(e.target.result)
          s.openCursor().onsuccess=e=>{
            const cursor=e.target.result
            if(cursor)done({key:cursor.key,value:cursor.value})
          }
        })
        if(!item)break
        const result=await send(item.value)
        if(result.status===401||result.status===403){
          stopped=true
          label.textContent='授权失效，补传已停止。请清除待传照片或联系管理员。'
          denied()
          return
        }
        if(!result.ok && result.status>=400 && result.status<500 && ![408,410,429].includes(result.status)){
          label.textContent='补传受阻 · '+result.status+'。照片仍在本机，请核对时钟与数据后刷新。'
          return
        }
        if(!result.ok && result.status!==410) throw Error('上传未确认 '+result.status)
        const ack=result.ok?await result.json():null
        await transaction(queue,s=>s.delete(item.key))
        if(ack)onSaved(ack,item.value.kind)
        delay=1000
      }
    }catch(e){
      label.textContent='补传暂停 · '+e.message+'，稍后重试'
      retry=setTimeout(flush,delay)
      delay=Math.min(delay*2,30000)
    }finally{running=false}
  }
  window.addEventListener('online',flush)
  window.addEventListener('pageshow',flush)
  discard.onclick=async()=>{
    if(!confirm('清除这台手机所有待传照片？正在发送的照片仍可能到达服务器。'))return
    await transaction(await db,s=>s.clear())
    update(0)
  }
  flush()
  return async record=>{
    if(stopped)throw Error('请重新配对')
    const key=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('')
    await transaction(await db,s=>{
      s.count().onsuccess=e=>{
        if(e.target.result>=50){s.transaction.abort();return}
        s.add({...record,key})
      }
    })
    label.textContent='已在本机保存，等待服务器确认'
    if(!retry)flush()
  }
}
