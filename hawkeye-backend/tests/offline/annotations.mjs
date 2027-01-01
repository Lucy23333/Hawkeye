import {MaterialError} from './materials.mjs'

// Region occupancy, independent of detector output, confidence and reset rules.
export const standard='region-3000ms.1'
const schema='hawkeye.annotations.1'

function requireLabel(ok,reason){
  if(!ok)throw new MaterialError('标注 · '+reason)
}

function exact(value,fields){
  requireLabel(value&&typeof value==='object'&&!Array.isArray(value)&&
    Object.keys(value).length===fields.length&&fields.every(k=>Object.hasOwn(value,k)),'字段缺失或不允许')
}

export function newProject(index){
  return {schema,standard,index:structuredClone(index),labels:index.clips.map(({id})=>({id,visits:null}))}
}

export function visit(enterMs,exitMs){
  return {enterMs,exitMs,shouldAlert:exitMs-enterMs>=3000}
}

// Compare a saved snapshot with a newly verified video index, including every
// boundary and the earliest deletion deadline. Never infer negatives from null.
function matchIndex(saved,index){
  const keys=['schema','origin','sourceId','sha256','nextDeleteAt','durationMs','width','height','frames']
  exact(saved,[...keys,'clips'])
  requireLabel(index.schema==='hawkeye.video.1'&&keys.every(k=>saved[k]===index[k]),'原片、授权期限或索引不匹配')
  requireLabel(Array.isArray(saved.clips)&&saved.clips.length===index.clips.length,'片段数量不符')
  const fields=['id','startMs','endMs','firstFrame','frameCount']
  for(const [i,c] of saved.clips.entries()){
    exact(c,fields)
    requireLabel(fields.every(k=>c[k]===index.clips[i][k]),'片段编号、边界或帧范围不符')
  }
}

export function checkVisits(clip,visits){
  requireLabel(Array.isArray(visits),'需确认无人入区或标记出入区间')
  let cursor=clip.startMs
  for(const entry of visits){
    exact(entry,['enterMs','exitMs','shouldAlert'])
    const {enterMs,exitMs,shouldAlert}=entry
    requireLabel(Number.isSafeInteger(enterMs)&&Number.isSafeInteger(exitMs)&&
      cursor<=enterMs&&enterMs<exitMs&&exitMs<=clip.endMs,'区间须在片段内按时间排列，不能重叠或为空')
    requireLabel(shouldAlert===visit(enterMs,exitMs).shouldAlert,'应报标记与独立的 3 秒标准不符')
    cursor=exitMs
  }
}

export function checkProject(project,index,{complete=false,now=Date.now()}={}){
  exact(project,['schema','standard','index','labels'])
  requireLabel(project.schema===schema&&project.standard===standard,'版本或标注标准不匹配')
  matchIndex(project.index,index)
  requireLabel(Number.isSafeInteger(now)&&now<Date.parse(index.nextDeleteAt),'已到清理时间')
  const {labels}=project
  requireLabel(Array.isArray(labels)&&labels.length===index.clips.length,'标注数量与片段不符')
  const summary={clips:labels.length,pending:0,empty:0,visits:0,expected:0}
  for(const [i,label] of labels.entries()){
    exact(label,['id','visits'])
    const clip=index.clips[i]
    requireLabel(label.id===clip.id,'片段标注错位')
    if(label.visits===null){summary.pending++;continue}
    checkVisits(clip,label.visits)
    if(!label.visits.length)summary.empty++
    summary.visits+=label.visits.length
    summary.expected+=label.visits.filter(v=>v.shouldAlert).length
  }
  requireLabel(!complete||!summary.pending,'仍有未标注片段')
  return summary
}
