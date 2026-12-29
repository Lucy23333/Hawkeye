// Same synthetic experiment for the command-line checks and the offline page.
import {Presence,inZone} from '../../web/vision/detection.mjs'
import {score,summarize} from '../metrics.mjs'

export const step=500, dwell=3000, zone={left:.5,top:0,right:1,bottom:1}
export const box=x=>({x:x-24,y:180,w:48,h:180,score:.91})
export const settings={
  scenes:['empty','outside','brief','stay','return'],
  choices:[1000,2000,3000,4000,5000],
  hash:{
    dev:'232627f80241ada3a960dabbc32f3adfc00591811d9e83ad2010ac68f84d0734',
    eval:'01bd3003b6e5803fc58c5f96824fd0f40127603a0706ff13534b38436c5c4810'
  }
}
const modes=['A','B','C','D']

// Generate the underlying scene before applying any detector faults.
function sceneAt(id){
  const [batch,scene,n]=id.split('-'), i=Number(n)
  const start=2+i%4+(batch==='dev'?1:0)
  const end=start+8+i%3
  const again=end+(i%5===0?8:13)
  const visits=scene==='return'?[[start,end],[again,again+8]]:
    scene==='stay'||scene==='outside'?[[start,end]]:
    scene==='brief'?[[start,start+2+i%4]]:[]
  return {batch,scene,i,start,visits}
}
export function actors(id,t){
  const {batch,scene,i,visits}=sceneAt(id)
  if(!visits.some(([a,b])=>a<=t&&t<=b))return []
  return [box(scene==='outside'?(batch==='dev'?80:120)+5*t:420+(batch==='dev'?5:11)*i+t%3)]
}

function fixture(batch,scene,i){
  const id=batch+'-'+scene+'-'+String(i).padStart(2,'0')
  const {start,visits}=sceneAt(id)
  // Ground truth stays fixed at 3 s even if the tested detector uses a different dwell.
  const windows=scene==='outside'?[]:visits.filter(([a,b])=>(b-a)*step>=dwell)
  const frames=Array.from({length:40},(_,t)=>{
    if(id==='eval-empty-07'&&t>=4&&t<=11)return [box(420+11*i+t%3)]
    if(id==='eval-stay-04'&&t===start+4)return []
    return actors(id,t)
  })
  return {id,windows,frames}
}

export function samples(batch){
  if(!Object.hasOwn(settings.hash,batch))throw Error('未知批次')
  return settings.scenes.flatMap(scene=>Array.from({length:10},(_,i)=>fixture(batch,scene,i+1)))
}

export function replay({frames},dwellMs=dwell){
  const p=new Presence(true,dwellMs)
  const alarms={A:[],B:[],C:[],D:[]}
  let first
  for(const [t,boxes] of frames.entries()){
    const inside=boxes.filter(b=>inZone(b,zone,0,0)).length
    if(boxes.length)alarms.A.push(t)
    if(inside){
      alarms.B.push(t)
      first??=t
      if(t-first+1>=3&&(t-first)*step>=dwellMs)alarms.C.push(t)
    }else first=undefined
    if(p.observe(inside,t*step))alarms.D.push(t)
  }
  return alarms
}

export function prepare(batch,dwellMs){
  if(!settings.choices.includes(dwellMs))throw Error('停留时长不支持')
  return {batch,dwellMs,clips:samples(batch).map(c=>({...c,alarms:replay(c,dwellMs)}))}
}

export function analyze({batch,dwellMs,clips},labels=null){
  const rows=[]
  for(const {id,windows,alarms} of clips){
    if(labels!==null&&!Object.hasOwn(labels,id))continue
    const truth=labels===null?windows:labels[id]
    const stats={}
    for(const mode of modes){
      const s=score(truth,alarms[mode],step)
      stats[mode]=summarize([s])
      stats[mode].wait=s.wait
    }
    rows.push({id,windows:truth,alarms,stats})
  }
  const summary={}
  for(const mode of modes)summary[mode]=summarize(rows.map(r=>r.stats[mode]))
  return {batch,dwellMs,source:labels===null?'reference':'manual',rows,summary}
}

export function addWindow(windows,start,end){
  if(!Number.isInteger(start)||!Number.isInteger(end)||start<0||end>=40||end<start)
    throw Error('结束帧不能早于起始帧，帧号范围为 0 到 39')
  if(windows.some(([a,b])=>a<=end&&start<=b))throw Error('区间不能重叠，含起止两帧')
  return [...windows,[start,end]].sort((a,b)=>a[0]-b[0])
}

export const project=(labels,dwellMs)=>({schema:'hawkeye.synthetic.1',hash:settings.hash,dwellMs,labels})

export function restore(text){
  const data=JSON.parse(text)
  if(data?.schema!==project({},dwell).schema||!settings.choices.includes(data.dwellMs)||
     !data.labels||typeof data.labels!=='object'||Array.isArray(data.labels)||
     ['dev','eval'].some(b=>data.hash?.[b]!==settings.hash[b]))throw Error('项目版本、参数或数据批次不匹配')
  const valid=new Set([...samples('dev'),...samples('eval')].map(c=>c.id))
  const labels={}
  for(const [id,windows] of Object.entries(data.labels)){
    if(!valid.has(id)||!Array.isArray(windows)||windows.length>40)throw Error('样本编号或区间无效')
    labels[id]=windows.reduce((acc,pair)=>{
      if(!Array.isArray(pair)||pair.length!==2)throw Error('应报区间格式无效')
      return addWindow(acc,...pair)
    },[])
  }
  return project(labels,data.dwellMs)
}

// Only fixed identifiers and numeric values enter the report. Frame numbers are zero based.
export function csv({batch,dwellMs,source,rows,summary}){
  const lines=[['dataset','hash','batch','labels','clips','tick_ms','dwell_ms','confirm_hits','reset_ms',
    'sample','method','expected','total','matched','duplicates','outside','miss','precision','recall',
    'wait_p50_ms','wait_p95_ms','windows_inclusive','alarm_frames']]
  for(const {id,windows,alarms,stats} of [{id:'ALL',stats:summary},...rows]){
    for(const m of modes){
      const s=stats[m]
      lines.push(['synthetic-1',settings.hash[batch],batch,source,rows.length,step,dwellMs,3,5000,
        id,m,s.expected,s.total,s.match,s.duplicates,s.outside,s.miss,s.precision,s.recall,...s.waitMs,
        windows?.map(w=>'['+w.join('-')+']').join('|'),alarms?.[m].join('|')])
    }
  }
  return lines.map(line=>line.join(',')).join('\r\n')+'\r\n'
}
