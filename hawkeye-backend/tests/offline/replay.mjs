import {lstatSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual} from 'node:util'
import {Presence,inZone} from '../../web/vision/detection.mjs'
import {summarize} from '../metrics.mjs'
import {checkMaterials,MaterialError} from './materials.mjs'
import {readDocuments} from './material-check.mjs'
import {readVideo,verifyVideo} from './video-import.mjs'
import {loadProject} from './annotate.mjs'
import {checkProject,standard} from './annotations.mjs'
import {bundle,loadTrace} from './freeze.mjs'
import {checkTrace,digest} from './detections.mjs'
import {publish} from './publish.mjs'

const modes=['A','B','C','D']
export const rules=Object.freeze({hits:3,dwellMs:3000,maxGapMs:3000,resetMs:5000})
const byMode=fn=>Object.fromEntries(modes.map(m=>[m,fn(m)]))
function fail(message){throw new MaterialError('回放 · '+message)}

export function parseZone(value){
  const parts=value.split(',')
  if(parts.length!==4||!parts.every(x=>/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(x)))fail('需要四个 0 到 1 的区域坐标')
  const [left,top,right,bottom]=parts.map(Number)
  if(!(left<right&&top<bottom))fail('区域必须有正宽度和高度')
  return {left,top,right,bottom}
}

// Consume one shared timeline per clip. Labels are only available to the scorer.
export function trigger(samples,zone,{dx,dy}){
  const presence=new Presence(true,rules.dwellMs)
  const alarms=byMode(()=>[])
  const missing=[],weakOnly=[]
  let hits=0,since,previous
  for(const sample of samples){
    const {frame,ms,boxes,weak}=sample
    const point={frame,ms}
    if(sample.missing){
      missing.push(point)
      hits=0
      presence.interrupt() // preserve occupied; no evidence of departure
      continue
    }
    if(ms-previous>rules.maxGapMs)hits=0
    previous=ms
    if(!boxes.length&&weak.length)weakOnly.push(point)
    const inside=boxes.some(b=>inZone(b,zone,dx,dy))
    if(boxes.length)alarms.A.push(point)
    if(inside){
      alarms.B.push(point)
      if(!hits)since=ms
      if(++hits>=rules.hits&&ms-since>=rules.dwellMs)alarms.C.push(point)
    }else hits=0
    if(presence.observe(inside,ms))alarms.D.push(point)
  }
  return {alarms,missing,weakOnly}
}

// Unlike the old fixed-tick lab, visits use half-open source milliseconds.
// An early trigger remains a match or duplicate, never a second denominator.
export function score(visits,alarms){
  const matched=new Set(),wait=[]
  let i=0,duplicates=0,outside=0,early=0
  const events=alarms.map(({frame,ms})=>{
    while(i<visits.length&&visits[i].exitMs<=ms)i++
    const v=visits[i]
    const visit=v&&v.enterMs<=ms?i:null
    if(visit===null||!v.shouldAlert){
      outside++
      return {frame,ms,visit,kind:'outside',early:false}
    }
    const delay=ms-v.enterMs
    const first=!matched.has(i)
    if(first){matched.add(i);wait.push(delay)}
    else duplicates++
    const premature=delay<3000
    if(premature)early++
    return {frame,ms,visit,kind:first?'match':'duplicate',early:premature}
  })
  const missed=[]
  visits.forEach((v,k)=>{if(v.shouldAlert&&!matched.has(k))missed.push(k)})
  const match=matched.size,miss=missed.length
  return {events,missed,stats:{expected:match+miss,match,duplicates,outside,miss,early,wait}}
}

export function compare(index,samples,labels,zone,geometry){
  let offset=0
  const clips=index.clips.map((clip,i)=>{
    const end=offset+clip.frameCount
    const {alarms,missing,weakOnly}=trigger(samples.slice(offset,end),zone,geometry)
    offset=end
    const {visits}=labels[i]
    const methods=byMode(m=>score(visits,alarms[m]))
    return {...clip,visits,missing,weakOnly,methods}
  })
  const summary=byMode(m=>{
    const stats=clips.map(c=>c.methods[m].stats)
    return {...summarize(stats),early:stats.reduce((n,s)=>n+s.early,0)}
  })
  return {clips,summary}
}

export function replay(video,project,trace,detector,zone,split){
  const {index}=video
  const labels=checkProject(project,index,{complete:true})
  const detections=checkTrace(trace,video,detector)
  const {clips,summary}=compare(index,trace.body.samples,project.labels,zone,detector.geometry)
  return {schema:'hawkeye.replay.1',origin:index.origin,split,sourceId:index.sourceId,
    sourceSha256:index.sha256,nextDeleteAt:index.nextDeleteAt,projectSha256:digest(JSON.stringify(project)),
    standard,zone,rules,labels,detections,clips,summary}
}

export function run([out,projectFile,traceFile,rect,id,input,...files],reader){
  if(!out?.endsWith('.json')||!files.length){
    console.error('Usage: node tests/offline/replay.mjs NEW.json PROJECT.json TRACE.json LEFT,TOP,RIGHT,BOTTOM SOURCE_ID VIDEO.mp4 MANIFEST.json ...')
    return 2
  }
  if(lstatSync(out,{throwIfNoEntry:false}))fail('请指定未占用的新文件')
  const zone=parseZone(rect)
  const docs=readDocuments(files)
  const video=readVideo(docs,id,input,{reader,timeline:true})
  const {index}=video
  const {split}=docs.flatMap(d=>d.batches).find(b=>b.sources.some(s=>s.id===id))
  const report=replay(video,loadProject(projectFile),loadTrace(traceFile),bundle(index).detector,zone,split)
  const deadline=Date.parse(index.nextDeleteAt)
  verifyVideo(resolve(input),index.sha256,deadline)
  const current=readDocuments(files)
  checkMaterials(current)
  if(!isDeepStrictEqual(current,docs))fail('清单已变化，请重新核对')
  publish(out,report,deadline)
  return report.summary
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    const result=run(process.argv.slice(2))
    if(typeof result==='number')process.exitCode=result
    else console.log(JSON.stringify(result))
  }catch(error){
    console.error(error instanceof MaterialError?error.message:'回放 · 无法读取或保存')
    process.exitCode=1
  }
}
