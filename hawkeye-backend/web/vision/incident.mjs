import {predictionLimitMs} from './tracking.mjs'

const levels={record:'记录',attention:'关注',warning:'警告',emergency:'紧急'}
export const statuses={open:'待处理',reviewing:'复核中',closed:'已关闭'}

export function riskLabel(rule){
  return levels[rule?.risk_level]||({alert:'人员预警',review:'待复核',clear:'空场',unarmed:'未布防'})[rule?.status]||'历史记录'
}

// Indices of the first stored samples after long intervals. Sequence
// numbers alone cannot tell us how much time elapsed or why.
export function sampleGaps(samples){
  const gaps=[]
  for(let i=1;i<samples.length;i++){
    if(samples[i].ms-samples[i-1].ms>predictionLimitMs)gaps.push(i)
  }
  return gaps
}

export function ruleSummary(rule){
  if(!rule)return ''
  const summary=[]
  if(rule.incident_id)summary.push('事件 #'+rule.incident_id)
  const track=rule.observation?.track
  if(track){
    const gaps=sampleGaps(track.samples)
    summary.push('目标 #'+track.track_id+' · 采样跨度 '+(track.samples.at(-1).ms-track.samples[0].ms)/1000+' 秒')
    if(gaps.length)summary.push('长间隔 '+gaps.length+' 处')
  }
  if(rule.source)summary.push(Number.isInteger(rule.people)?rule.people+' 人':'人数未知')
  if(rule.notification?.action==='escalated')summary.push('风险升级')
  if(rule.notification?.action==='merged')summary.push('已合并 · 最高'+levels[rule.notification.peak])
  if(rule.rule_version)summary.push('规则 '+rule.rule_version.slice(0,8))
  return summary.join(' · ')
}

// Never infer a line crossing from a potentially ambiguous association.
export function observation(episode,points,track,behavior){
  const data={episode_id:episode,model:'yolov8n-web-v1',track,behavior}
  if(points.length<=64)data.points=points
  return JSON.stringify(data)
}

export function footPoint(box,dx,dy){
  const unit=x=>Math.round(Math.max(0,Math.min(1,x))*10000)/10000
  return {x:unit((box.x+box.w/2-dx)/(640-2*dx)),y:unit((box.y+box.h-dy)/(640-2*dy))}
}
