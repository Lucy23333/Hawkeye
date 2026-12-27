const levels={record:'记录',attention:'关注',warning:'警告',emergency:'紧急'}
export const statuses={open:'待处理',reviewing:'复核中',closed:'已关闭'}

export function riskLabel(rule){
  return levels[rule?.risk_level]||({alert:'人员预警',review:'待复核',clear:'空场',unarmed:'未布防'})[rule?.status]||'历史记录'
}

export function ruleSummary(rule){
  if(!rule)return ''
  const summary=[]
  if(rule.incident_id)summary.push('事件 #'+rule.incident_id)
  if(rule.source)summary.push(Number.isInteger(rule.people)?rule.people+' 人':'人数未知')
  if(rule.notification?.action==='escalated')summary.push('风险升级')
  if(rule.notification?.action==='merged')summary.push('已合并 · 最高'+levels[rule.notification.peak])
  if(rule.rule_version)summary.push('规则 '+rule.rule_version.slice(0,8))
  return summary.join(' · ')
}

// Positions represent only this frame. Without a tracker we cannot assert
// which previous foot point belongs to the same person.
export function observation(episode,points){
  const data={episode_id:episode,model:'yolov8n-web-v1'}
  if(points.length<=64)data.points=points
  return JSON.stringify(data)
}

export function footPoint(box,dx,dy){
  const unit=x=>Math.round(Math.max(0,Math.min(1,x))*10000)/10000
  return {x:unit((box.x+box.w/2-dx)/(640-2*dx)),y:unit((box.y+box.h-dy)/(640-2*dy))}
}
