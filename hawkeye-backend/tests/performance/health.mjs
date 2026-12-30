// Point samples approximate the preceding fixed slots. Never stretch a good
// sample across missing slots or infer that a live heartbeat implies video.
export const policy={slotMs:10000,maxLagMs:1500,frameMs:3000,inferenceMs:8000,probeMs:3000}

export function classify({mode,now,frameMs,inferenceMs,pending,missedDelta,service,probe}){
  let capture='unknown',inference='unknown'
  if(['idle','paused','stalled'].includes(mode))capture='down'
  else if(['active','manual','degraded','inference_stale','starting'].includes(mode)&&now>0&&frameMs>0&&frameMs<=now){
    if(now-frameMs>policy.frameMs)capture='down'
    else if(mode!=='starting')capture='ok'
  }
  if(capture==='down'||['manual','degraded','inference_stale'].includes(mode))inference='down'
  else if(capture==='ok'&&inferenceMs>0&&inferenceMs<=now)
    inference=now-inferenceMs<policy.inferenceMs?'ok':'down'
  const queue=pending>0||missedDelta>0?'down':pending==null||missedDelta==null?'unknown':'ok'
  const checks=[capture,inference,queue,service,probe]
  const endToEnd=checks.includes('down')?'down':checks.every(v=>v==='ok')?'ok':'unknown'
  return {capture,inference,queue,endToEnd}
}

// Read counters twice on the same page. A missing previous observation makes
// a per-slot rate unknowable, even when the new observation is healthy.
export function rates(previous,current){
  if(!previous||!current||current.elapsedMs<=previous.elapsedMs)return {}
  const windowMs=current.elapsedMs-previous.elapsedMs
  const result={windowMs}
  if(Number.isSafeInteger(current.missed)&&Number.isSafeInteger(previous.missed)&&current.missed>=previous.missed)
    result.missedDelta=current.missed-previous.missed
  for(const key of ['attempts','accepted','failed','stale','interrupted']){
    const delta=current[key]-previous[key]
    if(!Number.isSafeInteger(delta)||delta<0)return {}
    result[key]=delta
  }
  result.actualHz=result.attempts*1000/windowMs
  return result
}

export function summarizeHealth(rows,slots){
  if(!Number.isSafeInteger(slots)||slots<1)throw Error('invalid plan')
  const bySlot=new Map()
  for(const r of rows){
    if(!Number.isInteger(r.slot)||r.slot<1||r.slot>slots||bySlot.has(r.slot))throw Error('invalid slot')
    bySlot.set(r.slot,r)
  }
  const timeline=Array.from({length:slots},(_,i)=>bySlot.get(i+1)??{slot:i+1,reason:'missing'})
  const result={slots,plannedMs:slots*policy.slotMs}
  for(const key of ['capture','inference','queue','service','probe','endToEnd']){
    const counts={ok:0,down:0,unknown:0}
    for(const row of timeline){
      const status=row[key]??'unknown'
      if(!Object.hasOwn(counts,status))throw Error('invalid state')
      counts[status]++
    }
    result[key]={...counts,okFraction:counts.ok/slots,unknownMs:counts.unknown*policy.slotMs,downMs:counts.down*policy.slotMs}
  }
  const last=key=>timeline.findLast(r=>r[key]!=null)?.[key]??null
  for(const key of ['lastFrameMs','lastInferenceMs','noticeMs','eventId','missed'])result[key]=last(key)
  result.gaps=timeline.filter(r=>r.reason!=='ok').map(({slot,reason})=>({slot,reason}))
  return result
}
