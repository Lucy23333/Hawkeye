import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {baseline,distribution,samplingSummary} from './baseline.mjs'
import {policy} from './health.mjs'
import {readReport} from './health-report.mjs'
import {readScale,scaleHTML} from './scale-report.mjs'

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const sizes=[10000,100000,1000000]
const recoverySteps={
  normal:'',hidden:'paused background recovered',ended:'disconnected denied recovered',
  expiry:'queued expired stopped old_tab recovered'
}
const queueSteps={normal:'',reserve:'not_stored',abort:'not_stored',full:'offline_44 offline_45 offline_50 not_stored',
  lost:'lost_reply',held:'conflict'}
const cases=['sampling','delivery','health-normal','health-fault','clock','health-soak','health-stop',
  ...Object.keys(recoverySteps).map(k=>'recovery-'+k),...Object.keys(queueSteps).map(k=>'queue-'+k),
  ...sizes.map(n=>'scale-'+n)]

export function checkBatch(commit,batch,plans){
  assert.match(commit,/^[a-f0-9]{40}$/)
  assert.match(batch,uuid)
  const byCase=new Map(),versions=new Map()
  for(const p of plans){
    const kind=p.id.slice(0,-37)
    assert.equal(p.id.at(-37),'-')
    assert.match(p.id.slice(-36),uuid)
    assert.equal(p.commit,commit,'mixed revisions')
    assert.equal(p.regression,batch,'mixed regression batches')
    assert.equal(p.trackedChanges,false,'dirty revision')
    assert.deepEqual(p.baseline,baseline)
    for(const key of ['platform','arch','release','cpu','node','chrome','go','mysql']){
      if(key==='chrome'?['scale','clock'].includes(kind):['go','mysql'].includes(key)&&kind==='sampling')continue
      assert.ok(p[key],key)
      if(!versions.has(key))versions.set(key,p[key])
      assert.equal(p[key],versions.get(key),'different '+key)
    }
    if(/^(queue|health|recovery)-/.test(kind))assert.equal(kind.split('-')[1],p.kind)
    if(kind==='health-stop'||/^scale-/.test(kind))throw Error('expected original experiment kind')
    let key=kind
    if(kind==='scale')key+='-'+p.rows
    if(kind==='health-soak'){
      assert.equal(typeof p.interruptTest,'boolean')
      if(p.interruptTest)key='health-stop'
    }
    assert.ok(cases.includes(key)&&!byCase.has(key),'unknown or duplicate case '+key)
    byCase.set(key,p)
  }
  for(const key of cases)assert.ok(byCase.has(key),'missing '+key)
  return byCase
}

// These fixture CSVs contain only numbers and fixed tokens, never quoted fields.
export function rows(csv){
  const [header,...lines]=csv.split('\n'),keys=header.split(',')
  assert.equal(lines.pop(),'','truncated CSV')
  assert.ok(lines.length&&new Set(keys).size===keys.length)
  return lines.map(line=>{
    const fields=line.split(',')
    assert.equal(fields.length,keys.length)
    return Object.fromEntries(keys.map((key,i)=>{
      const v=fields[i]
      return [key,v===''?null:Number.isFinite(+v)?+v:v]
    }))
  })
}

export function verifySampling(data,summary){
  const {warmup,windowMs,cases:settings,width,height}=baseline.sampling
  assert.equal(summary.length,settings.length)
  let count=0
  for(const [i,setting] of settings.entries()){
    const samples=data.filter(r=>r.targetHz===setting.targetHz)
    count+=samples.length
    const start=samples[warmup].sampleMs,end=start+windowMs
    assert.ok(samples.at(-1).sampleMs>=end,'incomplete sampling window')
    for(const [j,r] of samples.entries()){
      assert.equal(r.phase,j<warmup?'warmup':r.sampleMs<end?'window':'after')
      assert.equal(r.tracking,String(setting.tracking))
      assert.ok(r.width===width&&r.height===height&&r.people===0&&r.status==='accepted')
      assert.ok(!j||r.seq>samples[j-1].seq&&r.sampleMs>=samples[j-1].finishedMs)
      assert.ok([r.frameMs,r.sampleMs,r.detectMs,r.resultMs,r.modelMs,r.finishedMs].every(Number.isFinite))
      assert.ok(r.frameMs<=r.sampleMs&&r.sampleMs<=r.detectMs&&r.detectMs<=r.resultMs&&r.modelMs>=0)
    }
    const {chrome,timeOrigin,...observed}=summary[i]
    assert.deepEqual(observed,{...setting,...samplingSummary(samples,start,end)})
    assert.ok(observed.attempts>1)
  }
  assert.equal(count,data.length)
}

export function verifyDelivery(data,summary){
  const count=baseline.delivery.visits,bytes={},durations={}
  assert.equal(data.length,count)
  assert.equal(new Set(data.map(r=>r.id)).size,count,'duplicate event id')
  for(const [i,r] of data.entries()){
    assert.ok(r.visit===i+1&&r.id>0&&Object.values(r).every(Number.isFinite))
    assert.equal(r.ruleMs,r.trigger-r.entry)
    assert.equal(r.linkMs,r.notice-r.trigger)
    assert.equal(r.totalMs,r.notice-r.entry)
    assert.equal(r.uploadToSseMs,r.sse-r.send)
    assert.equal(r.pageMs,r.notice-r.sse)
    assert.ok(r.ruleMs>=baseline.rule.dwellMs&&r.trigger<=r.send&&r.send<=r.sse&&r.sse<=r.notice)
    assert.ok(r.transactionMs>=r.persistMs&&r.persistMs>=r.commitMs)
    assert.ok(r.previewBytes>r.previewJPEG&&r.captureBytes>r.captureJPEG+r.observationJSON)
  }
  for(const k of Object.keys(data[0])){
    if(k.endsWith('Ms'))durations[k]=distribution(data.map(r=>r[k]))
    if(/Bytes$|JPEG$|JSON$/.test(k))bytes[k]=data.reduce((n,r)=>n+r[k],0)
  }
  assert.deepEqual(summary,{count,bytes,durations})
}

export function verifyScenario(key,data,s){
  const kind=key.split('-')[1],queue=key.startsWith('queue-')
  assert.equal(s.kind,kind)
  const middle=(queue?queueSteps:recoverySteps)[kind]
  const end=queue?'drained stable':'confirmed'
  assert.equal(data.map(r=>r.step).join(' '),['baseline',middle,end].filter(Boolean).join(' '))
  const last=data.at(-1)
  assert.equal(last.pending,0)
  assert.equal(s.pending,0)
  if(queue){
    const missed=Number(['reserve','abort','full'].includes(kind))
    const confirmed=kind==='full'?51:kind==='held'?0:1
    const duplicateReceipts=Number(kind==='lost'),manualDiscards=Number(kind==='held')
    const enqueued=confirmed+manualDiscards,uploads=enqueued+duplicateReceipts
    for(const [k,n] of Object.entries({missed,confirmed,enqueued,uploads})){
      assert.equal(last[k],n)
      assert.equal(s[k],n)
    }
    assert.equal(s.duplicateReceipts,duplicateReceipts)
    assert.equal(s.manualDiscards,manualDiscards)
    assert.equal(s.verifiedOriginals,kind==='full'?50:duplicateReceipts)
    assert.equal(last.queuedBytes,0)
    if(kind==='held')assert.equal(data[1].held,1)
    if(kind==='lost')assert.equal(data[1].uncertain,1)
    if(kind==='full')assert.deepEqual(data.slice(1,4).map(r=>[r.pending,r.pressure]),[[44,'normal'],[45,'near'],[50,'full']])
    if(missed){
      assert.equal(data.at(-3).lastMissedReason,({reserve:'reserve',abort:'write',full:'capacity'})[kind])
      assert.ok(s.replacementDelayMs>=4998&&s.replacementDelayMs<=12000)
    }else assert.equal(s.replacementDelayMs,null)
  }else{
    assert.equal(s.uploads,1)
    assert.equal(s.confirmedMs,last.now)
    assert.equal(last.mode,'active')
    assert.ok(s.eventId>0)
    if(kind!=='normal'){
      assert.equal(s.detectMs,data.find(r=>['paused','disconnected','stopped'].includes(r.step)).now)
      assert.equal(s.recoveredMs,data.at(-2).now)
      assert.ok(s.injectMs<=s.detectMs&&s.detectMs<=s.actionMs&&s.actionMs<=s.recoveredMs&&s.recoveredMs<=s.confirmedMs)
    }
    if(kind==='expiry'){
      assert.equal(s.retainedEvidence,true)
      assert.equal(data[3].pending,1)
      assert.equal(data[3].mode,'idle')
    }
  }
}

function verifyClock(data,s){
  const armed=t=>{
    const hour=(new Date(t).getUTCHours()+8)%24
    return hour>=22||hour<6
  }
  assert.equal(data.length,8)
  assert.equal(new Set(data.map(r=>r.id)).size,8)
  for(const r of data){
    const alert=armed(r.receivedMs)
    assert.equal(r.ageMs,r.receivedMs-r.capturedMs)
    assert.equal(r.decidedMs,r.receivedMs+7)
    assert.equal(r.status,alert?'alert':'unarmed')
    assert.equal(r.change,alert===armed(r.capturedMs)?null:alert?'received_armed':'received_unarmed')
    assert.equal(r.clock,r.ageMs<0?'ahead':r.ageMs>60000?'late_or_slow':'unverified')
  }
  assert.deepEqual(s,{events:8,alerts:5,differingWindows:4,lateOrSlow:3,ahead:2})
  assert.deepEqual(s,{events:data.length,alerts:data.filter(r=>r.status==='alert').length,
    differingWindows:data.filter(r=>r.change).length,lateOrSlow:data.filter(r=>r.ageMs>60000).length,
    ahead:data.filter(r=>r.ageMs<0).length})
}

export function verifyHealth(p,data,s){
  assert.deepEqual(p.policy,policy)
  const fault=p.kind==='fault',stop=p.kind==='soak'&&p.interruptTest
  assert.equal(p.slots,fault?11:p.kind==='normal'?3:6)
  if(p.kind==='soak')assert.equal(p.durationSeconds,60)
  const reasons=fault?'ok inference ok stalled ok queue ok late idle ok service_down'.split(' '):
    Array(stop?2:p.slots).fill('ok')
  assert.deepEqual(data.map(r=>r.reason),reasons)
  assert.deepEqual(data.map(r=>r.slot),reasons.map((_,i)=>i+1))
  const {ok,down,unknown}=s.endToEnd
  assert.deepEqual([ok,down,unknown],fault?[5,5,1]:stop?[2,0,4]:[p.slots,0,0])
  const ids=data.filter(r=>r.probe==='ok').map(r=>r.eventId)
  assert.ok(ids.every(id=>id>0))
  assert.equal(ids.length,fault?9:reasons.length)
  assert.equal(new Set(ids).size,fault?9:reasons.length)
  if(stop)assert.equal(s.endToEnd.unknownMs,40000)
}

export async function audit(manifest,root){
  const [commit,batch,...ids]=manifest.split('\n')
  assert.equal(ids.pop(),'','truncated manifest')
  assert.equal(ids.length,cases.length)
  const read=(id,file)=>readFile(join(root,id,file),'utf8')
  const plans=await Promise.all(ids.map(async id=>{
    assert.match(id,/^[a-z0-9-]+$/)
    const plan=JSON.parse(await read(id,'experiment.json'))
    assert.equal(plan.id,id)
    return plan
  }))
  const byCase=checkBatch(commit,batch,plans)
  const runs={},scale=[]
  for(const [key,p] of byCase){
    const dir=join(root,p.id)
    const s=JSON.parse(await read(p.id,'summary.json'))
    const csv=async file=>rows(await read(p.id,file))
    if(key.startsWith('scale-')){
      scale.push(await readScale(dir))
    }else if(key.startsWith('health-')){
      assert.deepEqual(await readReport(dir),s)
      verifyHealth(p,await csv('health.csv'),s)
    }else if(key==='sampling'){
      verifySampling(await csv('metrics.csv'),s)
    }else{
      const data=await csv('events.csv')
      if(key==='delivery'){
        assert.equal(p.suite,'integrated')
        verifyDelivery(data,s)
      }else if(key==='clock')verifyClock(data,s)
      else verifyScenario(key,data,s)
    }
    runs[key]={id:p.id,summary:s}
  }
  // Reuse the scale report's same-environment checks and compare all three tiers.
  scale.sort((a,b)=>a.plan.rows-b.plan.rows)
  assert.equal(scaleHTML(scale),await read(scale.at(-1).plan.id,'report.html'))
  assert.equal(new Set(Object.keys(recoverySteps).map(k=>runs['recovery-'+k].summary.eventId)).size,4)
  return {commit,batch,baseline:baseline.version,runs}
}

export function html({commit,batch,runs}){
  const get=k=>runs[k].summary
  const round=n=>n.toFixed(2)
  const ms=d=>round(d.p50)+' / '+round(d.p95)+' ms'
  const link=k=>'<a href="../../performance/'+runs[k].id+'/report.html">展开报告</a>'
  const health=k=>{
    const {ok,down,unknown}=get(k).endToEnd
    return ok+' 正常 · '+down+' 中断 · '+unknown+' 未知'
  }
  const queue=Object.keys(queueSteps).map(k=>get('queue-'+k))
  const total=k=>queue.reduce((n,s)=>n+s[k],0)
  const clock=get('clock')
  const table=items=>'<table>'+items.map(([label,value])=>'<tr><th>'+label+'</th><td>'+value+'</td></tr>').join('')+'</table>'
  const delivery=get('delivery')
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hawkeye · 合成回归</title>
<style>body{font:16px/1.6 system-ui;color:#173739;margin:3em auto;max-width:52em;padding:0 1em;overflow-wrap:anywhere}
h2{font-size:1.2em;margin-top:2em}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.6em;border-bottom:1px solid #d6e1de}
th{width:39%;background:#f1f7f5}a{color:#00675c}small{color:#45615c}</style>
<h1>Hawkeye · 合成回归</h1><small>提交 ${commit.slice(0,12)} · 批次 ${batch} · 20 组实验</small>
<h2>正常运行</h2>
<p>灰画面采样与模拟入区送达分开测量。时延列为 P50 / P95，单位毫秒。</p>
${table([...get('sampling').map(r=>['目标 '+r.targetHz+' Hz','发起 '+round(r.actualHz)+' Hz · 采用 '+round(r.acceptedHz)+' Hz']),
['20 次入区至提示',ms(delivery.durations.totalMs)],['规则等待',ms(delivery.durations.ruleMs)],['触发至提示',ms(delivery.durations.linkMs)],
['独立监测',health('health-normal')],['连续 60 秒',health('health-soak')+' · '+link('health-soak')]])}
<h2>故障演练</h2>
${table([['独立监测',health('health-fault')],['受控中断',health('health-stop')+' · '+link('health-stop')],
...['hidden','ended','expiry'].map((k,i)=>{
  const r=get('recovery-'+k)
  return [['回到前台','断流后重开','重新登录'][i],'操作后 '+(r.recoveredMs-r.actionMs)+' ms 恢复']
}),['队列六轮',total('enqueued')+' 张入队 · '+total('confirmed')+' 张确认 · '+total('manualDiscards')+' 张冲突手动清除'],
['补拍延迟', ['reserve','abort','full'].map(k=>get('queue-'+k).replacementDelayMs).join(' / ')+' ms（预留空间、写入中止、满队列）'],
['时钟边界',clock.events+' 份回执 · '+clock.alerts+' 次提醒 · '+clock.differingWindows+' 次布防差异']])}
<h2>数据规模</h2>
${table(sizes.map(n=>[n/10000+' 万条 · 四路刷新',ms(get('scale-'+n)['parallel.refresh'])]))}
<p>${link('scale-1000000')} · 含三档查询计划与对照。单机元数据查询不含网络传输。</p>
<p>仅核对本机合成实验。未覆盖真实设备、识别精度、全天运行或跨平台验收。每槽 10 秒，未知时段保留在分母内。</p></html>\n`
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [file,flag,...extra]=process.argv.slice(2)
  assert.ok(file&&(!flag||flag==='--html')&&!extra.length,'expected runs.txt [--html]')
  const result=await audit(await readFile(file,'utf8'),fileURLToPath(new URL('../../../local/performance/',import.meta.url)))
  process.stdout.write(flag?html(result):JSON.stringify(result,null,2)+'\n')
}
