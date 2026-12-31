// Limits are per account and device. Expired captures require an explicit
// local discard; an old picture must never silently become a new event.
export const capacity = {count:50, bytes:64*1024*1024, reserve:8*1024*1024, ttl:7*86400000}

export function queueName(account,id) {
  // Preserve the database, key generator and record shape used by paired phones.
  if(account===null && id.startsWith('MOB-'))return 'hawkeye-'+id
  if(!account || !id)throw Error('无法确认待传账号或设备')
  return 'hawkeye-browser-'+JSON.stringify([account,id])
}

// Only failures before a local transaction commits may re-arm detection.
export class NotStoredError extends Error {
  constructor(reason,message,cause){
    super(message,{cause})
    this.reason=reason
  }
}

export function pressure(count,bytes){
  if(count>=capacity.count||bytes>=capacity.bytes)return 'full'
  if(count>=capacity.count*.9||bytes>=capacity.bytes*.9)return 'near'
  return 'normal'
}

function admissionFailure(count,bytes,size,free){
  if(count>=capacity.count || bytes+size>capacity.bytes)return new NotStoredError('capacity','待传队列已满，请恢复连接或处理待传照片')
  if(free-size<capacity.reserve)return new NotStoredError('reserve','本机可用空间不足，请腾出空间')
  return null
}

export function admission(count,bytes,size,free=Infinity){
  return admissionFailure(count,bytes,size,free)?.message??null
}

export function receiptAction(status,ack,key,phone){
  if(status===401||status===403)return 'pause'
  if(!status||status===408||status===429||status>=500)return 'retry'
  if(status!==200 || !Number.isSafeInteger(ack?.id) || ack.id<1 || !ack.rule)return 'hold'
  if(ack.request_id!==key && !(phone && ack.request_id===undefined))return 'hold'
  return 'saved'
}

export function nextAttempt(attempt,retryAfter=0){
  const jitter=(.75+Math.random()*.5)*1500*2**Math.min(attempt,5)
  return Math.min(60000,Math.max(jitter,1000*retryAfter))
}

const expired=(record,now)=>now-(record.queuedAt??record.captured)>=capacity.ttl
export function selectPending(records,now){
  let ready,wait=Infinity,held=0,reason='',oldest=0,bytes=0,retrying=0,uncertain=0
  for(const r of records){
    bytes+=r.blob?.size??0
    if(r.captured>0&&(!oldest||r.captured<oldest))oldest=r.captured
    const blocked=r.blocked||(expired(r,now)?'超过 7 天，停止自动补传':'')
    if(blocked){held++;reason ||= blocked}
    else {
      if(r.attempts>0)retrying++
      if(r.uncertain)uncertain++
      if(r.next>now)wait=Math.min(wait,r.next-now)
      else if(!ready || (r.next||0)<(ready.next||0))ready=r
    }
  }
  return {ready,wait,held,reason,oldest,count:records.length,bytes,retrying,uncertain,pressure:pressure(records.length,bytes)}
}

function openQueue(name) {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(name,1)
    request.onupgradeneeded=()=>request.result.createObjectStore('frames',{autoIncrement:true})
    request.onsuccess=()=>resolve(request.result)
    request.onerror=()=>reject(request.error)
    request.onblocked=()=>reject(Error('请关闭其他值守标签页'))
  })
}

// Read both the original phone Blob and the byte fallback. A broken entry
// stays on disk, counts toward capacity and is never sent or silently deleted.
function readRecord(slot,row){
  const blob=row?.blob
  const native=blob instanceof Blob
  const bytes=blob?.data instanceof ArrayBuffer?blob.data.byteLength:0
  const size=native?blob.size:bytes
  const validImage=size>0&&(native||(blob.size===size&&typeof blob.type==='string'))
  const validTime=Number.isSafeInteger(row?.captured)&&row.captured>0
  if(!validImage||!validTime||typeof row.key!=='string'||!/^[0-9a-f]{32}$/i.test(row.key)||
    (row.queuedAt!=null&&!Number.isSafeInteger(row.queuedAt))||
    (row.next!=null&&!Number.isFinite(row.next))||
    !['manual','detector'].includes(row.kind)){
    return {slot,captured:validTime?row.captured:0,blob:{size},blocked:'本机记录损坏，请人工核对'}
  }
  return {...row,slot}
}

// The queue is small and bounded. Scan in one transaction for atomic admission
// across tabs. Never hold the transaction open while waiting for the network.
function inspect(db,fn) {
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('frames','readwrite')
    const store=tx.objectStore('frames')
    let result,error
    tx.oncomplete=()=>resolve(result)
    tx.onabort=()=>reject(error || Error('本机写入失败，请检查浏览器存储空间',{cause:tx.error}))
    const records=[]
    store.openCursor().onsuccess=e=>{
      const cursor=e.target.result
      if(cursor){
        records.push(readRecord(cursor.key,cursor.value))
        cursor.continue()
        return
      }
      try{result=fn(store,records)}
      catch(err){error=err;tx.abort()}
    }
  })
}

async function remainingSpace(){
  try{
    const {quota,usage}=await navigator.storage.estimate()
    if(Number.isFinite(quota-usage))return quota-usage
  }catch{} // Some browsers only report exhaustion when the transaction aborts.
  return Infinity
}

const blockedReason=status=>({
  400:'格式或采集时间错误',409:'编号与内容冲突',410:'原事件已删除，禁止重传',
  413:'图片过大',415:'图片格式不支持',200:'回执与抓拍不符'
})[status]||'上传被拒绝 '+status

export async function outbox({account,id,send,onSaved,denied,report}) {
  const db=await openQueue(queueName(account,id))
  let running=false, retry, stopped=false, rerun=false, missed=0, enqueued=0, confirmed=0
  let lastMissedMs=null,lastMissedReason=null
  let stats={count:0,oldest:0},known=false
  const update=s=>{
    const {ready,...summary}=s
    stats=summary
    known=true
    const oldest=s.oldest?'，最早 '+new Date(s.oldest).toLocaleString():''
    const queue=s.count?'本机待传 '+s.count+' 张'+oldest:'本机无待传照片'
    const held=s.held?' · 需处理 '+s.held+' 张，'+s.reason:''
    const pending=s.count>s.held?' · 等待服务器确认'+(!ready?'，稍后自动重试':''):''
    const warning=s.pressure==='full'?' · 队列已满':s.pressure==='near'?' · 队列接近上限':''
    report(queue+warning+held+pending+(missed?' · 本页未保存 '+missed+' 张':''),s.count,s.held)
  }
  function pause(){
    stopped=true
    clearTimeout(retry)
    report('授权失效，待传照片仍在本机，请用原账号重新登录或检查配对。',stats.count)
    denied()
  }
  async function deliver(item){
    let result
    // Rebuild only the upload copy. Retry and review updates keep the stored bytes.
    if(item.blob.data instanceof ArrayBuffer){
      item={...item,blob:new Blob([item.blob.data],{type:item.blob.type})}
    }
    try{result=await send(item)}catch{result=null}
    const ack=result?.ack
    const status=result?.redirected?401:result?.status
    const action=receiptAction(status,ack,item.key,account===null)
    if(action==='pause'){pause();return}
    const saved=await inspect(db,(store,rows)=>{
      // A second tab may already have confirmed or discarded this record.
      const row=rows.find(r=>r.slot===item.slot && r.key===item.key)
      if(!row)return
      const {slot,...value}=row
      if(action==='saved'){store.delete(slot);return true}
      if(row.blocked)return
      if(action==='hold')value.blocked=blockedReason(status)
      else {
        // Even a subsequent rate limit cannot resolve a previous lost reply.
        if(!status||status===408||status>=500)value.uncertain=true
        value.attempts=(row.attempts||0)+1
        value.next=Date.now()+nextAttempt(value.attempts-1,result?.retryAfter||0)
      }
      store.put(value,slot)
    })
    if(saved){
      confirmed++
      if(!stopped)onSaved(ack,item.kind,item.runID)
    }
  }
  async function flush(){
    if(stopped)return
    if(running){rerun=true;return}
    running=true
    clearTimeout(retry)
    try{
      while(!stopped){
        const s=await inspect(db,(_,rows)=>selectPending(rows,Date.now()))
        if(stopped)break
        update(s)
        // While the browser reports offline, do not spend the retry budget.
        // The online event wakes the queue even after a long outage.
        if(navigator.onLine===false)break
        if(!s.ready){
          if(Number.isFinite(s.wait))retry=setTimeout(flush,s.wait)
          break
        }
        await deliver(s.ready)
      }
    }catch{
      known=false
      report('本机待传数据暂时无法读取，请检查存储空间，稍后重试',stats.count)
      retry=setTimeout(flush,5000)
    }finally{
      running=false
      if(rerun){rerun=false;flush()}
    }
  }
  async function enqueue(record){
    if(stopped)throw Error('待传已暂停，请重新授权')
    let snapshot
    try{
      const key=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('')
      const queuedAt=Date.now()
      async function persist(blob){
        const free=await remainingSpace()
        snapshot=await inspect(db,(store,rows)=>{
          const bytes=rows.reduce((sum,r)=>sum+r.blob.size,0)
          const failure=admissionFailure(rows.length,bytes,blob.size,free)
          if(failure)throw failure
          const item={...record,key,queuedAt,blob}
          store.add(item)
          return selectPending([...rows,item],Date.now())
        })
      }
      try{await persist(record.blob)}
      catch(err){
        // Some storage engines reject Blobs even with ample quota. Retry only
        // after abort, outside the transaction, and repeat admission atomically.
        if(!['UnknownError','DataCloneError'].includes(err.cause?.name??err.name))throw err
        const data=await record.blob.arrayBuffer()
        await persist({data,size:data.byteLength,type:record.blob.type})
      }
    }catch(err){
      const failure=err instanceof NotStoredError?err:new NotStoredError('write','本机写入失败，请检查浏览器存储空间',err)
      missed++
      lastMissedMs=Date.now()
      lastMissedReason=failure.reason
      flush()
      throw failure
    }
    // A notification error after commit must never trigger a second capture.
    enqueued++
    try{if(!stopped)update(snapshot)}finally{flush()}
  }
  async function discard(heldOnly){
    await inspect(db,(store,rows)=>{
      for(const r of rows)if(!heldOnly||r.blocked||expired(r,Date.now()))store.delete(r.slot)
    })
    if(stopped)report('已清除本机待传照片，上传仍暂停',0)
    else flush()
  }
  window.addEventListener('online',flush)
  window.addEventListener('pageshow',flush)
  flush()
  return {enqueue,discard,pause,get stats(){return stats},
    get diagnostics(){
      return {pending:known?stats.count:null,oldestMs:known&&stats.oldest?stats.oldest:null,
        held:known?stats.held:null,awaiting:known?stats.count-stats.held:null,
        retrying:known?stats.retrying:null,uncertain:known?stats.uncertain:null,
        queuedBytes:known?stats.bytes:null,pressure:known?stats.pressure:null,
        enqueued,confirmed,missed,lastMissedMs,lastMissedReason}
    }}
}
