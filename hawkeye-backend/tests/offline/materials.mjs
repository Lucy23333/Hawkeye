// Offline declarations only. No file locators, model output or human labels.
export const schema='hawkeye.materials.1'
export const scenes=['empty','outside','brief','stay','return']
export const minimum=10

export class MaterialError extends Error {}
function requireField(condition,where,reason){
  if(!condition)throw new MaterialError(where+' · '+reason)
}

function fields(value,where,names){
  requireField(value&&typeof value==='object'&&!Array.isArray(value),where,'需要对象')
  const keys=Object.keys(value)
  for(const name of names)requireField(Object.hasOwn(value,name),where+'.'+name,'缺少字段')
  requireField(keys.length===names.length,where,'存在未允许的字段')
}
function list(value,where){
  requireField(Array.isArray(value)&&value.length>0,where,'需要非空数组')
  return value
}
function unique(set,key,where){
  requireField(!set.has(key),where,'重复编号或重复原片，不能拆批或跨组复用')
  set.add(key)
}
function identifier(value,prefix,where){
  requireField(typeof value==='string'&&value.startsWith(prefix+'-')&&/^[a-z]-[0-9a-f]{16}$/.test(value),where,'匿名编号格式错误')
}
function instant(value,where){
  const ms=typeof value==='string'?Date.parse(value):NaN
  requireField(Number.isFinite(ms)&&new Date(ms).toISOString()===value,where,'需要 UTC 时间，精确到毫秒')
  return ms
}

// JSON.parse normally keeps only the last value for a repeated property.
// Count key tokens before accepting a document, including escaped key names.
export function parseManifest(text){
  let doc,keys=0
  try{
    doc=JSON.parse(text,(_,value)=>{
      if(value&&typeof value==='object'&&!Array.isArray(value))keys+=Object.keys(value).length
      return value
    })
  }catch{throw new MaterialError('清单 JSON 无效')}
  let tokens=0,quoted=false
  for(let i=0;i<text.length;i++){
    if(quoted&&text[i]==='\\')i++
    else if(text[i]==='"')quoted=!quoted
    else if(!quoted&&text[i]===':')tokens++
  }
  requireField(tokens===keys,'清单','存在重复字段')
  return doc
}

function authorization(batch,where,origin,now){
  const path=where+'.authorization',a=batch.authorization
  fields(a,path,['ref','status','purpose','controlledView','participantsCleared','audio','storage','external','validFrom','validUntil','deleteAt'])
  if(origin==='synthetic')requireField(a.ref==='synthetic',path+'.ref','合成样例使用专用标记')
  else identifier(a.ref,'a',path+'.ref')
  const policy={status:'active',purpose:'offline-evaluation',controlledView:true,participantsCleared:true,
    audio:false,storage:'local-only',external:false}
  for(const [key,expected] of Object.entries(policy)){
    requireField(a[key]===expected,path+'.'+key,'未满足本地离线实验范围')
  }
  const from=instant(a.validFrom,path+'.validFrom'),until=instant(a.validUntil,path+'.validUntil')
  const deletion=instant(a.deleteAt,path+'.deleteAt')
  requireField(from<=now&&now<until,path,'授权尚未开始或已到期')
  requireField(now<deletion&&deletion<=until,path+'.deleteAt','已到清理时间或超出授权期限')
  return {from,deletion}
}

function cohort(){
  return {batches:0,sources:0,clips:0,durationMs:0,scenes:Object.fromEntries([...scenes,'other'].map(k=>[k,0]))}
}

// Check dev and eval together. A split belongs to the whole recording session.
// Every source appears exactly once, with its clips in chronological order.
export function checkMaterials(documents,now=Date.now()){
  const batches=new Set(),sources=new Set(),hashes=new Set(),clips=new Set()
  const groups={dev:cohort(),eval:cohort()},recordings=new Map()
  let origin,deadline=Infinity
  requireField(Number.isSafeInteger(now),'清单','校验时间无效')
  for(const [n,doc] of list(documents,'清单').entries()){
    const file='清单 '+(n+1)
    fields(doc,file,['schema','origin','batches'])
    requireField(doc.schema===schema,file+'.schema','清单版本不支持')
    requireField(['synthetic','recorded'].includes(doc.origin),file+'.origin','来源不支持')
    origin??=doc.origin
    requireField(doc.origin===origin,file+'.origin','合成和实录清单必须分开校验')
    for(const [i,batch] of list(doc.batches,file+'.batches').entries()){
      const b=file+'.batches['+i+']'
      fields(batch,b,['id','split','camera','authorization','sources'])
      identifier(batch.id,'b',b+'.id')
      unique(batches,batch.id,b+'.id')
      identifier(batch.camera,'m',b+'.camera')
      requireField(['dev','eval'].includes(batch.split),b+'.split','仅支持 dev 或 eval')
      const group=groups[batch.split]
      group.batches++
      const {from,deletion}=authorization(batch,b,origin,now)
      deadline=Math.min(deadline,deletion)
      for(const [j,source] of list(batch.sources,b+'.sources').entries()){
        const s=b+'.sources['+j+']'
        fields(source,s,['id','sha256','recordedAt','durationMs','clips'])
        identifier(source.id,'v',s+'.id')
        unique(sources,source.id,s+'.id')
        requireField(typeof source.sha256==='string'&&/^[0-9a-f]{64}$/.test(source.sha256),s+'.sha256','原片摘要格式错误')
        unique(hashes,source.sha256,s+'.sha256')
        const start=instant(source.recordedAt,s+'.recordedAt')
        requireField(Number.isSafeInteger(source.durationMs)&&source.durationMs>0,s+'.durationMs','时长必须为正整数毫秒')
        requireField(start>=from&&start+source.durationMs<=now,s+'.recordedAt','录制不在已授权且已结束的时间内')
        if(!recordings.has(batch.camera))recordings.set(batch.camera,[])
        recordings.get(batch.camera).push({start,end:start+source.durationMs,split:batch.split,where:s})
        group.sources++
        let cursor=0
        for(const [k,clip] of list(source.clips,s+'.clips').entries()){
          const c=s+'.clips['+k+']'
          fields(clip,c,['id','scene','startMs','endMs'])
          identifier(clip.id,'c',c+'.id')
          unique(clips,clip.id,c+'.id')
          requireField(typeof clip.scene==='string'&&Object.hasOwn(group.scenes,clip.scene),c+'.scene','场景类型无效')
          const {startMs,endMs}=clip
          requireField(Number.isSafeInteger(startMs)&&Number.isSafeInteger(endMs)&&
            cursor<=startMs&&startMs<endMs&&endMs<=source.durationMs,c,'片段须按时间排列、互不重叠且在原片范围内')
          cursor=endMs
          group.scenes[clip.scene]++
          group.clips++
          group.durationMs+=endMs-startMs
          requireField(Number.isSafeInteger(group.durationMs),c,'累计时长超出范围')
        }
      }
    }
  }
  // Renamed or re-encoded copies may have distinct digests but retain a common camera clock.
  for(const times of recordings.values()){
    const ends={dev:-Infinity,eval:-Infinity}
    for(const {start,end,split,where} of times.sort((a,b)=>a.start-b.start)){
      requireField(start>=ends[split==='dev'?'eval':'dev'],where,'同一机位的录像时间跨组重叠')
      ends[split]=Math.max(ends[split],end)
    }
  }
  const missing=Object.fromEntries(scenes.map(k=>[k,Math.max(0,minimum-groups.eval.scenes[k])]))
  return {schema,origin,groups,evalMinimumPerScene:minimum,missing,evalQuotaMet:Object.values(missing).every(n=>n===0),
    recordedEvalClips:origin==='recorded'?groups.eval.clips:0,nextDeleteAt:new Date(deadline).toISOString()}
}
