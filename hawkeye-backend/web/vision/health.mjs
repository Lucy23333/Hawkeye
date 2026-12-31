export function cameraMode(run,hidden,auto,readable,lastFrame,now){
  if(!run)return 'idle'
  if(hidden)return 'paused'
  if(run.waitingSince)return now-run.waitingSince<=3000?'starting':'stalled'
  if(!readable||!lastFrame||now-lastFrame>3000)return 'stalled'
  if(!auto)return 'manual'
  if(run.failed)return 'degraded'
  if(run.loading)return 'starting'
  if(!run.lastResult || run.lastResult<run.readyAt){
    return now-run.readyAt<8000?'starting':'inference_stale'
  }
  return now-run.lastResult<8000?'active':'inference_stale'
}

const local=ms=>ms?new Date(ms).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'暂无'

export function captureTime(rule){
  if(!rule?.captured_ms)return ''
  const kind=rule.clock_skew?'设备时间超前':rule.delayed?'疑似补传或慢钟':'设备上报'
  return kind+' '+local(rule.captured_ms)+' · 按接收时刻布防'
}

// Use the stored comparison only. A later schedule cannot explain an older decision.
export function decisionTimes(rule){
  if(rule?.time_basis!=='received_ms')return ''
  const time=ms=>ms?local(ms)+'.'+String(ms%1000).padStart(3,'0'):'未提供'
  const fields=['设备上报 '+time(rule.captured_ms),'接收 '+time(rule.received_ms),'判定 '+time(rule.decided_ms)]
  if(rule.captured_ms)fields.push('设备时间未经校验')
  fields.push('按接收时刻布防（UTC+8）')
  if(rule.window)fields.push('本次布防 '+({always:'全天',off:'关闭'}[rule.window]??rule.window))
  if(rule.window_mismatch==='received_armed')fields.push('按本次配置，设备时间在布防外，接收时已布防')
  if(rule.window_mismatch==='received_unarmed')fields.push('按本次配置，设备时间在布防内，接收时未布防')
  return fields.join(' · ')
}

export const cameraStates={active:'正在识别',manual:'手动采集',idle:'未启动',paused:'后台暂停',
  starting:'启动中',stalled:'画面中断',inference_stale:'推理中断',degraded:'自动识别不可用',offline:'心跳中断'}

export function deviceHealth(h){
  if(!h)return ''
  // The server measures heartbeat age on its own clock, independently of the desk.
  const mode=cameraStates[h.state]||'未知'
  return [mode+' · 心跳 '+local(h.heartbeat_ms),
    '有效帧 '+local(h.last_frame_ms),
    '推理成功 '+local(h.last_inference_ms),
    '本机待传 '+h.queue_length+' 张'+(h.oldest_ms?' · 最早 '+local(h.oldest_ms):'')].join('\n')
}
