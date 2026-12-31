import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {distribution} from './baseline.mjs'

const workloads={latest:'最新 100 张',pending:'待处理 100 组',history:'五张证据时间线',stats:'全库与七日统计',
  merge_hit:'合并命中',merge_miss:'合并未命中',refresh:'四路全部完成'}
const groups={serial:['latest','pending','history','stats','merge_hit','merge_miss'],
  parallel:['latest','pending','history','stats','refresh'],materialize:['stats'],indexed:['merge_hit','merge_miss']}
const rounds=20
const keys=Object.entries(groups).flatMap(([mode,names])=>names.map(name=>mode+'.'+name))

export function summarizeScale(samples){
  const buckets=new Map(keys.map(key=>[key,new Map()]))
  for(const {mode,name,round,ns} of samples){
    const bucket=buckets.get(mode+'.'+name)
    assert.ok(bucket&&Number.isInteger(round)&&round>=1&&round<=rounds&&!bucket.has(round),'invalid or duplicate sample')
    assert.ok(Number.isSafeInteger(ns)&&ns>0,'invalid duration')
    bucket.set(round,ns)
  }
  const result={}
  for(const [key,values] of buckets){
    assert.equal(values.size,rounds,'incomplete '+key)
    result[key]=distribution([...values.values()].map(ns=>ns/1e6))
  }
  for(let i=1;i<=rounds;i++){
    const elapsed=buckets.get('parallel.refresh').get(i)
    for(const name of groups.parallel)assert.ok(buckets.get('parallel.'+name).get(i)<=elapsed,'invalid batch duration')
  }
  return result
}

export const header='mode,name,round,ns'
export async function readScale(dir){
  const read=name=>readFile(join(dir,name),'utf8')
  const plan=JSON.parse(await read('experiment.json'))
  const plans=JSON.parse(await read('plans.json'))
  assert.ok([10000,100000,1000000].includes(plan.rows)&&plan.scaleVersion===1)
  assert.ok(plan.history===plan.rows&&plan.tasks===plan.rows*3/20&&plan.devices===10&&plan.rounds===rounds&&plan.parallel===4)
  assert.ok(Number.isSafeInteger(plan.indexBuildNs)&&plan.indexBuildNs>0)
  assert.match(plan.commit,/^[a-f\d]{40}$/)
  for(const [key,n] of Object.entries({latest:1,pending:1,history:3,stats:2,merge_hit:2,merge_miss:2})){
    for(const mode of ['serial','materialize','indexed']){
      if(!groups[mode].includes(key))continue
      const trees=plans[mode+'.'+key]
      assert.equal(trees?.length,n,'missing plan '+key)
      for(const tree of trees)assert.match(tree,/actual time=/)
    }
  }
  const [columns,...lines]=(await read('samples.csv')).split('\n')
  assert.equal(columns,header)
  assert.equal(lines.pop(),'','unterminated sample')
  const samples=lines.map(line=>{
    const fields=line.split(',')
    assert.equal(fields.length,4)
    return {mode:fields[0],name:fields[1],round:Number(fields[2]),ns:Number(fields[3])}
  })
  const summary=summarizeScale(samples)
  assert.deepEqual(summary,JSON.parse(await read('summary.json')))
  return {plan,plans,summary}
}

const escape=text=>String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const ms=x=>x.toLocaleString('zh-CN',{minimumFractionDigits:3,maximumFractionDigits:3})
export function scaleHTML(runs){
  assert.ok(runs.length>0)
  const first=runs[0].plan
  for(const [i,{plan}] of runs.entries()){
    if(i)assert.ok(plan.rows>runs[i-1].plan.rows,'expected increasing sizes')
    for(const k of ['commit','trackedChanges','schema','poolBytes','go','mysql','cpu'])assert.equal(plan[k],first[k],'different '+k)
  }
  const columns=runs.map(({plan})=>'<th>'+plan.rows/10000+' 万条</th>').join('')
  const table=(title,modes)=>{
    const rows=modes.flatMap(mode=>groups[mode].map(name=>{
      const label=({materialize:'物化 · ',indexed:'索引 · '})[mode]??''
      const cells=runs.map(({summary})=>{
        const {p50,p95}=summary[mode+'.'+name]
        return '<td>'+ms(p50)+' / <b>'+ms(p95)+'</b></td>'
      })
      return '<tr><td>'+label+workloads[name]+'</td>'+cells.join('')+'</tr>'
    }))
    return '<h2>'+title+'</h2><section><table><thead><tr><th>项目</th>'+columns+'</tr></thead><tbody>'+rows.join('')+'</tbody></table></section>'
  }
  const details=runs.map(({plan,plans})=>'<h3>'+plan.rows/10000+' 万条 · 临时索引构建 '+ms(plan.indexBuildNs/1e6)+' ms</h3>'+
    Object.entries(plans).map(([key,trees])=>'<details><summary>'+escape(key)+'</summary><pre>'+escape(trees.join('\n'))+'</pre></details>').join('')).join('')
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Hawkeye · 数据规模压测</title><style>
body{font:16px/1.6 system-ui;color:#173641;max-width:950px;margin:2em auto;padding:0 1em;font-variant-numeric:tabular-nums}
section,pre{overflow:auto}table{width:100%;border-collapse:collapse;white-space:nowrap}th,td{text-align:right;padding:.45em .75em;border-bottom:1px solid #dde6e7}
th{background:#edf4f4}td:first-child,th:first-child{text-align:left}h2{margin-top:1.6em;font-size:1.25em}b,summary{color:#07695f}summary{cursor:pointer}
pre{background:#eff5f6;padding:1em;font-size:13px}</style>
<h1>Hawkeye · 数据规模压测</h1>
<p>${first.commit.slice(0,12)}${first.trackedChanges?' · 开发试跑':''} · ${escape(first.go)} · MySQL ${escape(first.mysql)} · 缓冲池 ${first.poolBytes/1048576} MiB · ${escape(first.cpu)}</p>
<p>单元格为 P50 / <b>P95</b>，单位毫秒。每项 20 轮，按升序第 10 与第 19 个样本计算。单机合成元数据，10 个设备，无图片和网络传输。</p>
${table('串行基线',['serial'])}
${table('四路并发刷新',['parallel'])}
<p>每轮同时释放四个读取任务。总耗时从同时放行到四项完成并核对结果，单项计时只覆盖处理函数。</p>
${table('临时库对照',['materialize','indexed'])}
<p>统计对照只对独立连接关闭派生表合并。索引对照只在基线完成后新增 (device_id, id)，未强制使用。合并测试含设备锁、查询、分组和回滚，不含写入原图。</p>
<h2>执行计划</h2><p>EXPLAIN ANALYZE 单独执行，计划中的时间不计入上述样本。每档均使用独立空库，固定顺序，未控制冷热缓存。结果只适用于该负载。</p>
${details}</html>\n`
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const dirs=process.argv.slice(2)
  const html=dirs[0]==='--html'
  if(html)dirs.shift()
  assert.ok(dirs.length,'expected one or more scale run directories')
  const runs=await Promise.all(dirs.map(readScale))
  process.stdout.write(html?scaleHTML(runs):JSON.stringify(runs.map(({plan,summary})=>({rows:plan.rows,summary})),null,2)+'\n')
}
