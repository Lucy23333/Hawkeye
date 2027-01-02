import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {visit,standard} from './annotations.mjs'
import {publish} from './publish.mjs'
import {compare,rules} from './replay.mjs'

const tickMs=10
const zone={left:.5,top:0,right:1,bottom:1}
const box={x:400,y:180,w:80,h:200,score:.9}

// One fixed source per motion. A failed detection during occlusion is an
// observed empty frame, not a missing inference. Labels never select frames.
function source(windows){
  const endMs=windows.at(-1)[1]+1000
  return Array.from({length:endMs/tickMs},(_,frame)=>{
    const ms=frame*tickMs
    const visible=windows.some(([a,b])=>a<=ms&&ms<b)
    return {frame,ms,boxes:visible?[box]:[],weak:[]}
  })
}

function sweep(kind,durationMs,rows,visits,hz){
  const stride=1000/hz/tickMs
  const samples=[],clips=[]
  // Each offset is a separate replay with its own clean state. Source
  // indices and timestamps are never renumbered in the sampled sequence.
  for(let offset=0;offset<stride;offset++){
    const start=samples.length
    for(let i=offset;i<rows.length;i+=stride)samples.push(rows[i])
    const selected=samples.slice(start).map(({frame,ms,boxes})=>({frame,ms,detected:boxes.length>0}))
    clips.push({phaseMs:offset*tickMs,frameCount:selected.length,selected})
  }
  const result=compare({clips},samples,clips.map(()=>({visits})),zone,{dx:0,dy:0})
  // Count the second visit separately so the easy first one cannot hide a miss.
  const reentryMatches=kind==='reentry'
    ?result.clips.filter(c=>c.methods.D.events.some(e=>e.visit===1&&e.kind==='match')).length
    :null
  return {kind,durationMs,sourceFrames:rows.length,hz,periodMs:stride*tickMs,
    phaseCount:stride,reentryMatches,...result}
}

export function boundaries(){
  const groups=[]
  function add(kind,durationMs,rows,visits){
    for(const hz of [2,5,10])groups.push(sweep(kind,durationMs,rows,visits,hz))
  }
  for(const dwell of [2900,3000,3100,3200,3500]){
    add('dwell',dwell,source([[1000,1000+dwell]]),[visit(1000,1000+dwell)])
  }
  for(const gap of [4900,5000,5100,5200,5500]){
    const rows=source([[1000,5000],[5000+gap,9000+gap]])
    add('reentry',gap,rows,[visit(1000,5000),visit(5000+gap,9000+gap)])
    add('occlusion',gap,rows,[visit(1000,9000+gap)])
  }
  return {schema:'hawkeye.sampling-boundaries.1',origin:'synthetic',input:'controlled-boxes',
    clock:'simulated',tickMs,box,zone,standard,rules,groups}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [out,...extra]=process.argv.slice(2)
  if(extra.length||(out!==undefined&&!out.endsWith('.json'))){
    console.error('Usage: node tests/offline/sampling-boundaries.mjs [NEW.json]')
    process.exitCode=2
  }else{
    const report=boundaries()
    console.log('合成预设框 · 模拟采样 · 未运行模型或测量设备频率')
    console.table(report.groups.map(({kind,durationMs,hz,phaseCount,reentryMatches,summary:{C,D}})=>({
      kind,durationMs,hz,phases:phaseCount,expected:D.expected,
      C_miss:C.miss,C_dup:C.duplicates,D_miss:D.miss,D_dup:D.duplicates,D_reentry:reentryMatches
    })))
    if(out){
      try{publish(out,report,Infinity)}
      catch(error){
        console.error(error.code==='EEXIST'?'文件已存在，请指定新文件':'无法保存采样报告')
        process.exitCode=1
      }
    }
  }
}
