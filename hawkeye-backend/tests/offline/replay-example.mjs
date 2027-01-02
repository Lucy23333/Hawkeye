// Controlled marker geometry only. This is deliberately not a frozen model
// trace and cannot be passed off to the replay command as one.
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {visit,standard} from './annotations.mjs'
import {geometry} from './detections.mjs'
import {compare,rules} from './replay.mjs'

export function exampleSamples(){
  // Fixed motion of the practice marker in 160 x 96, mapped to the padded 640 input.
  return Array.from({length:150},(_,frame)=>{
    const inside=[[11,40],[45,75],[80,111],[115,148]].some(([a,b])=>a<=frame&&frame<b)
    const boxes=frame<10?[]:[{x:(inside?120:40)*4-34,y:256,w:68,h:128,score:.9}]
    return {frame,ms:frame*100,boxes,weak:[]}
  })
}

export function example(){
  const zone={left:.5,top:0,right:1,bottom:1}
  const edges=[0,10,43,78,150]
  const clips=edges.slice(1).map((end,i)=>({
    id:'example-'+(i+1),startMs:edges[i]*100,endMs:end*100,firstFrame:edges[i],frameCount:end-edges[i]
  }))
  const labels=[[],[visit(1100,4000)],[visit(4500,7500)],[visit(8000,11100),visit(11500,14800)]]
    .map(visits=>({visits}))
  return {schema:'hawkeye.replay-example.1',origin:'synthetic',input:'controlled-boxes',standard,zone,rules,
    ...compare({clips},exampleSamples(),labels,zone,geometry({width:160,height:96}))}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const result=example()
  console.error('合成练习 · 预设检测框 · 未运行模型')
  console.table(Object.entries(result.summary).map(([method,s])=>({method,...s,waitMs:s.waitMs.join('/')})))
  for(const c of result.clips){
    for(const [method,{missed}] of Object.entries(c.methods)){
      for(const i of missed){
        const {enterMs,exitMs}=c.visits[i]
        console.log(method,c.id,'漏报 ['+enterMs+', '+exitMs+') ms')
      }
    }
  }
}
