// The monitor writes only numeric fields and fixed tokens, one complete line
// per slot. If a process dies mid-write, discard only the unterminated tail.
import {readFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {extraMetrics,soakSummary,soakHTML} from './soak.mjs'
import {policy,summarizeHealth} from './health.mjs'

export const metrics='slot observedMs rssKiB cpuPercent diskFreeBytes tasks windowMs attempts actualHz accepted failed stale interrupted detectorMs modelMs pending oldestMs oldestAgeMs missed missedDelta'.split(' ')
export const health='slot plannedMs observedMs lagMs mode now frameMs inferenceMs lastFrameMs lastInferenceMs capture inference queue service probe eventId noticeMs noticeDelayMs endToEnd reason'.split(' ')

function readSlots(source,columns){
  const [header,...lines]=source.split('\n')
  if(header!==columns.join(','))throw Error('unexpected monitor columns')
  lines.pop()
  return lines.map(line=>{
    const fields=line.split(',')
    if(fields.length!==columns.length)throw Error('invalid monitor row')
    return Object.fromEntries(columns.map((key,i)=>{
      const value=fields[i]
      if(!value)return [key,null]
      if(Number.isFinite(Number(value)))return [key,Number(value)]
      if(!/^[a-z_]+$/.test(value))throw Error('invalid monitor value')
      return [key,value]
    }))
  })
}

export function report(plan,healthCSV,metricsCSV){
  const soak=plan.kind==='soak'
  if(plan.policy.slotMs!==policy.slotMs||!['normal','fault','soak'].includes(plan.kind))throw Error('invalid experiment')
  const rows=readSlots(healthCSV,health)
  const measures=readSlots(metricsCSV,soak?metrics.concat(extraMetrics):metrics)
  // Metrics flush first. Never count a half-written slot as healthy.
  if(measures.length<rows.length||measures.length>rows.length+1)throw Error('missing metrics')
  for(const [i,row] of rows.entries()){
    if(row.slot!==measures[i].slot||row.observedMs!==measures[i].observedMs)throw Error('misaligned metrics')
    Object.assign(row,measures[i])
  }
  const details=soak?soakSummary(plan,rows):null
  const summary=summarizeHealth(rows,plan.slots)
  if(soak)summary.soak=details
  for(const key of ['rssKiB','cpuPercent','diskFreeBytes','actualHz','pending','oldestAgeMs','modelMs']){
    const values=rows.map(r=>r[key]).filter(Number.isFinite)
    summary[key]={n:values.length,min:values.length?Math.min(...values):null,max:values.length?Math.max(...values):null}
  }
  return summary
}

export async function readReport(dir){
  const read=name=>readFile(join(dir,name),'utf8')
  return report(JSON.parse(await read('experiment.json')),await read('health.csv'),await read('metrics.csv'))
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const html=process.argv.length===4&&process.argv[3]==='--html'
  if(!html&&process.argv.length!==3)throw Error('expected an experiment directory and optional --html')
  const summary=await readReport(process.argv[2])
  if(html&&!summary.soak)throw Error('expected a soak experiment')
  process.stdout.write(html?soakHTML(summary):JSON.stringify(summary,null,2)+'\n')
}
