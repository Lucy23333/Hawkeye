// Fixed plan boundaries keep a short or interrupted run from moving its last
// comparison window earlier. Timestamps are wall time, durations in ms.
import {classify,policy} from './health.mjs'

export const extraMetrics='hidden wallDriftMs held queuedBytes enqueued confirmed retrying uncertain'.split(' ')
export function soakSlots(seconds){
  if(!/^[1-9]\d*$/.test(seconds)||seconds<60||seconds>93600||seconds%10!==0)
    throw Error('expected 60..93600 seconds in multiples of 10')
  return seconds*1000/policy.slotMs
}

// A suspended Mac may stop advancing its monotonic timer. Do not stretch a
// scheduled experiment by the sleep interval, or repeat slots on clock rollback.
export function elapsed(wallMs,monotonicMs){
  return Math.max(wallMs,monotonicMs)
}

const dimensions={capture:'采集',inference:'推理',service:'服务',queue:'队列',probe:'探测',endToEnd:'综合'}
const labels={rssKiB:'Go RSS (KiB)',cpuPercent:'Go CPU (%)',diskFreeBytes:'可用空间 (B)',
  actualHz:'实际采样 (Hz)',modelMs:'最近推理 (ms)',noticeDelayMs:'提示延迟 (ms)',pending:'待传 (张)',tasks:'服务任务'}

function stats(rows,key){
  const values=rows.map(r=>r[key]).filter(Number.isFinite)
  const n=values.length
  return {n,mean:n?values.reduce((a,b)=>a+b,0)/n:null}
}

function validate(plan,rows){
  if(!Number.isSafeInteger(plan.startMs)||!Number.isSafeInteger(plan.loginMs)||plan.slots!==soakSlots(plan.durationSeconds)||
    plan.monitorVersion!==2||Object.keys(policy).some(k=>plan.policy[k]!==policy[k]))throw Error('invalid soak plan')
  const ids=new Set()
  for(const [i,r] of rows.entries()){
    if(r.slot!==i+1||r.plannedMs!==plan.startMs+r.slot*policy.slotMs||!Number.isFinite(r.lagMs)||r.lagMs<0)
      throw Error('invalid soak schedule')
    if(r.lagMs>policy.maxLagMs){
      if(r.reason!=='late'||Object.keys(dimensions).some(k=>r[k]!=='unknown')||
        Object.keys(r).some(k=>!Object.hasOwn(dimensions,k)&&!['slot','plannedMs','lagMs','reason'].includes(k)&&r[k]!==null))throw Error('late slot cannot contain observations')
      continue
    }
    if(!Number.isSafeInteger(r.observedMs)||!r.reason||r.reason==='late'||r.reason==='missing')throw Error('missing soak observation')
    if(!['ok','down','unknown'].includes(r.probe)||!['ok','down'].includes(r.service))
      throw Error('invalid external check')
    for(const k of ['attempts','accepted','failed','stale','interrupted','missed','missedDelta','pending','held','retrying','uncertain','queuedBytes','enqueued','confirmed']){
      if(r[k]!==null&&(!Number.isSafeInteger(r[k])||r[k]<0))throw Error('invalid '+k)
    }
    if(r.pending!==null&&r.held!==null&&(r.held>r.pending||r.retrying>r.pending-r.held||r.uncertain>r.retrying))
      throw Error('invalid queue breakdown')
    const expected=classify(r)
    if(Object.keys(expected).some(k=>r[k]!==expected[k]))throw Error('inconsistent health state')
    if(r.probe==='ok'){
      if(!Number.isSafeInteger(r.eventId)||r.eventId<1||ids.has(r.eventId)||!r.noticeMs||
         !Number.isFinite(r.noticeDelayMs)||r.noticeDelayMs<0||r.noticeDelayMs>policy.probeMs)
        throw Error('invalid probe evidence')
      ids.add(r.eventId)
    }
    if(rows[i-1]?.reason==='late'&&[r.windowMs,r.missedDelta,r.attempts,r.accepted].some(x=>x!==null))
      throw Error('counters span a gap')
    if((r.attempts===null)!==(r.actualHz===null))throw Error('missing sample rate')
    if(r.actualHz!==null&&(!(r.windowMs>0)||!Number.isInteger(r.attempts)||r.attempts<0||
       r.actualHz!==r.attempts*1000/r.windowMs))throw Error('invalid rate')
  }
}

export function soakSummary(plan,rows){
  validate(plan,rows)
  const {slots,startMs,loginMs}=plan
  const edgeSlots=Math.min(360,Math.ceil(slots/10))
  const first=rows.slice(0,edgeSlots),last=rows.slice(slots-edgeSlots)
  const edges={}
  for(const key of Object.keys(labels)){
    const a=stats(first,key),b=stats(last,key)
    edges[key]={first:a,last:b,delta:a.n&&b.n?b.mean-a.mean:null}
  }
  const periods=[]
  for(let slot=1;slot<=slots;slot++){
    const row=rows[slot-1]
    const state=row?.endToEnd??'unknown',reason=row?.reason??'missing'
    const prev=periods.at(-1)
    if(prev?.state===state&&prev.reason===reason)prev.to=slot
    else periods.push({from:slot,to:slot,state,reason})
  }
  const counts={}
  for(const key of ['attempts','accepted','failed','stale','interrupted','missedDelta']){
    const values=rows.map(r=>r[key]).filter(Number.isFinite)
    counts[key]={n:values.length,total:values.length?values.reduce((a,b)=>a+b,0):null}
  }
  // Plot at most 120 fixed buckets, retaining the number of observed samples.
  const bucketSlots=Math.ceil(slots/120)
  const rss=Array.from({length:Math.ceil(slots/bucketSlots)},(_,i)=>
    stats(rows.slice(i*bucketSlots,(i+1)*bucketSlots),'rssKiB'))
  return {startMs,loginMs,interruptTest:plan.interruptTest,bucketSlots,rss,endMs:startMs+slots*policy.slotMs,recorded:rows.length,
    missing:slots-rows.length,late:rows.filter(r=>r.reason==='late').length,
    hidden:rows.filter(r=>r.hidden===1).length,edgeSlots,edges,periods,counts}
}

const number=value=>value==null?'—':value.toLocaleString('zh-CN',{maximumFractionDigits:3})
const stateName={ok:'正常',down:'中断',unknown:'未知'}
const reasons={ok:'正常',missing:'未写入',late:'监测超期',page_missing:'页面缺测',service_down:'服务停止',
  delivery:'送达异常',inference:'推理异常',queue:'待传或缺测',resource_missing:'资源缺测',stalled:'画面停滞',
  paused:'页面暂停',idle:'停采',frame:'帧异常',inference_stale:'推理停顿'}
const lines=(items,fn)=>items.map(fn).join('')
const table=(columns,rows)=>'<table><thead><tr>'+lines(columns,c=>'<th>'+c+'</th>')+'</tr></thead><tbody>'+
  lines(rows,row=>'<tr>'+lines(row,c=>'<td>'+c+'</td>')+'</tr>')+'</tbody></table>'

function memoryPlot(s,slots){
  const peak=Math.max(...s.rss.map(b=>b.mean??0))
  if(!peak)return '<p>无进程内存观测</p>'
  const scale=800/slots
  const bars=s.rss.map(({n,mean},i)=>{
    if(!n)return ''
    const offset=s.bucketSlots*i
    const width=Math.min(slots-offset,s.bucketSlots)
    const height=100*mean/peak
    const fill=n===width?'#167465':'#b94727'
    return '<rect x="'+offset*scale+'" width="'+width*scale*.9+'" y="'+(100-height)+'" height="'+height+'" fill="'+fill+'"><title>槽 '+(offset+1)+' – '+(offset+width)+' · '+number(mean)+' KiB · '+n+' 次</title></rect>'
  })
  return '<p>每组最多 '+s.bucketSlots+' 槽，纵轴从 0 到 '+number(peak)+' KiB。缺测留空，部分缺测标橙。</p>'+
    '<svg viewBox="0 0 800 100" role="img" aria-label="Go 主进程 RSS 分组均值">'+bars.join('')+'</svg>'
}

// Only fixed labels and validated numbers enter the standalone report.
export function soakHTML(summary){
  const {soak:s,slots}=summary
  const time=ms=>new Date(ms).toISOString().replace('T',' ').slice(0,19)
  const total=key=>number(s.counts[key].total)
  const mean=x=>number(x.mean)+' ('+x.n+')'
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Hawkeye · 连续运行记录</title><style>
body{max-width:860px;margin:3em auto;padding:0 1em;color:#183b42;font:16px/1.6 system-ui;font-variant-numeric:tabular-nums}
h2{margin-top:1.8em;font-size:1.2em}table{width:100%;border-collapse:collapse}th,td{padding:.35em;text-align:right;border-bottom:1px solid #dce5e5}td:first-child,th:first-child{text-align:left}th{background:#edf4f4}
section{overflow:auto}aside{display:flex;height:20px}.ok{background:#167465}.down{background:#b94727}.unknown{background:#afb8c4}
</style><h1>Hawkeye · 合成连续运行</h1>
<p>${s.interruptTest?'受控中断演练':'正常轮'} · 登录完成 ${time(s.loginMs)} UTC</p>
<p>计划窗口（UTC） ${time(s.startMs)} 至 ${time(s.endMs)} · 每槽 10 秒</p>
<p>已写入 ${s.recorded} / ${slots} 槽，超期 ${s.late} 槽，未写入 ${s.missing} 槽。综合正常占计划的 ${number(summary.endToEnd.okFraction*100)}%。</p>
<aside>${lines(s.periods,p=>'<span class="'+p.state+'" style="flex:'+(p.to-p.from+1)+'"></span>')}</aside>
<p>绿为正常，橙为中断，灰为未知。槽尾抽样可能漏掉短时故障。</p>
${table(['检查项','正常','中断','未知'],Object.entries(dimensions).map(([k,label])=>[label,summary[k].ok,summary[k].down,summary[k].unknown]))}
<p>有效差分窗口内发起 ${total('attempts')} 次，采用 ${total('accepted')} 次，失败 ${total('failed')} 次，过期 ${total('stale')} 次，打断 ${total('interrupted')} 次。发起与回调分别计数，窗口边界可能有在途推理。</p>
<h2>Go 主进程内存</h2>${memoryPlot(s,slots)}
<h2>首尾各 ${s.edgeSlots} 槽 · 均值（样本数）</h2><section>
${table(['指标','开头','结尾','尾减首'],Object.entries(labels).map(([k,label])=>{const e=s.edges[k];return [label,mean(e.first),mean(e.last),number(e.delta)]}))}</section>
<h2>时间线</h2>${table(['计划槽位','综合状态','首要原因'],s.periods.map(p=>[p.from+' – '+p.to,stateName[p.state],Object.hasOwn(reasons,p.reason)?reasons[p.reason]:'见原始记录']))}
<p>合成空场与送达探测独立。资源仅覆盖 Go 主进程和临时卷。缺测不补零，首尾差值不能单独证明内存泄漏或长期稳定性。</p></html>\n`
}
