import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {MaterialError} from './materials.mjs'

export const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
export function fail(reason){throw new MaterialError('检测序列 · '+reason)}

export function geometry({width,height}){
  const ratio=Math.min(1,1280/Math.max(width,height))
  const scaledWidth=Math.round(width*ratio),scaledHeight=Math.round(height*ratio)
  if(!scaledWidth||!scaledHeight||width*height>4096*2160)fail('原片尺寸超出支持范围')
  const scale=640/Math.max(scaledWidth,scaledHeight)
  return {width,height,scaledWidth,scaledHeight,dx:(640-scaledWidth*scale)/2,dy:(640-scaledHeight*scale)/2}
}

// Walk the verified spans, never interpolate frames or restart time at a cut.
export function* schedule({index,timesMs}){
  let last=-1
  if(timesMs.length!==index.frames)fail('原片时间轴不完整')
  for(const {firstFrame,frameCount,startMs,endMs} of index.clips){
    for(let frame=firstFrame;frame<firstFrame+frameCount;frame++){
      const ms=timesMs[frame]
      if(!(ms>last&&ms>=startMs&&ms<endMs))fail('显示时刻与片段不符')
      last=ms
      yield {frame,ms}
    }
  }
}

function fields(obj,names){
  if(!obj||typeof obj!=='object'||Array.isArray(obj)||Object.keys(obj).length!==names.length||
    names.some(k=>!Object.hasOwn(obj,k)))fail('字段不完整或含额外内容')
}

function checkBoxes(list,weak){
  if(!Array.isArray(list)||list.length>(weak?32:8400))fail('检测框数量无效')
  let previous=1
  for(const box of list){
    fields(box,['x','y','w','h','score'])
    const {x,y,w,h,score}=box
    // Preserve raw worker coordinates, including boxes crossing a padded edge.
    if(![x,y,w,h,score,x+w,y+h].every(Number.isFinite)||w<=0||h<=0||
      score>previous||(weak?score<.2||score>=.5:score<.5))fail('检测框坐标、置信度或顺序无效')
    previous=score
  }
}

// The checksum covers the exact JSON body, including every empty or missed frame.
// It detects changes, not authorship. Always supply a freshly verified video.
export function seal(index,detector,chrome,samples){
  const body={schema:'hawkeye.detections.1',index,detector,chrome,samples}
  return {body,sha256:digest(JSON.stringify(body))}
}

export function checkTrace(trace,video,detector,now=Date.now()){
  fields(trace,['body','sha256'])
  const {body,sha256}=trace
  fields(body,['schema','index','detector','chrome','samples'])
  if(!(now<Date.parse(video.index.nextDeleteAt)))fail('已到清理时间')
  if(body.schema!=='hawkeye.detections.1'||!isDeepStrictEqual(body.index,video.index))fail('原片索引不匹配')
  if(!isDeepStrictEqual(body.detector,detector)||typeof body.chrome!=='string'||
      !/^\d+\.\d+\.\d+\.\d+$/.test(body.chrome))fail('模型或处理参数不匹配')
  if(!Array.isArray(body.samples))fail('需要逐帧记录')
  const result={frames:0,empty:0,missing:0,boxes:0,weak:0,sha256}
  for(const {frame,ms} of schedule(video)){
    const row=body.samples[result.frames++]
    if(row?.frame!==frame||row.ms!==ms)fail('帧号或显示时刻不匹配')
    if(row.missing==='inference'){
      fields(row,['frame','ms','missing'])
      result.missing++
      continue
    }
    fields(row,['frame','ms','boxes','weak'])
    checkBoxes(row.boxes,false)
    checkBoxes(row.weak,true)
    if(!row.boxes.length&&!row.weak.length)result.empty++
    result.boxes+=row.boxes.length
    result.weak+=row.weak.length
  }
  if(body.samples.length!==result.frames)fail('多余的帧')
  if(result.frames===result.missing)fail('没有成功推理的帧')
  if(sha256!==digest(JSON.stringify(body)))fail('序列摘要不匹配')
  return result
}
