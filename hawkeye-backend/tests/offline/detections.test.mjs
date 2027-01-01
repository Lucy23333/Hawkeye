import test from 'node:test'
import assert from 'node:assert/strict'
import {checkTrace,geometry,schedule,seal} from './detections.mjs'

const index={frames:6,nextDeleteAt:'2030-01-01T00:00:00.000Z',clips:[
  {startMs:0,endMs:100,firstFrame:0,frameCount:2},
  {startMs:200,endMs:400,firstFrame:3,frameCount:3}
]}
const video={index,timesMs:[0,33.375,100,200,250,399.999]}
const detector={minimum:.2,strong:.5}
const box=score=>({x:-5,y:3.5,w:30,h:70,score})
function fixture(){
  const samples=Array.from(schedule(video),time=>({...time,boxes:[],weak:[]}))
  samples[0].boxes.push(box(.8),box(.5))
  samples[1].weak.push(box(.4999),box(.2))
  samples[2]={frame:3,ms:200,missing:'inference'}
  return seal(structuredClone(index),structuredClone(detector),'1.2.3.4',samples)
}
const check=trace=>checkTrace(trace,video,detector,0)

test('exact frame ordinals, fractional PTS, missing inference and weak-only observations stay distinct',()=>{
  const trace=fixture()
  assert.deepEqual(trace.body.samples.map(r=>[r.frame,r.ms]),[[0,0],[1,33.375],[3,200],[4,250],[5,399.999]])
  const result={frames:5,empty:2,missing:1,boxes:2,weak:2,sha256:trace.sha256}
  assert.deepEqual(check(trace),result)
  assert.deepEqual(check(JSON.parse(JSON.stringify(trace))),result)
  assert.throws(()=>checkTrace(trace,video,detector,Date.parse(index.nextDeleteAt)),/清理/)
})

test('source, processing, timestamp, count and label isolation checks precede the digest',()=>{
  for(const [edit,pattern] of [
    [b=>b.index.frames++,/索引/],[b=>b.index.clips[0].endMs++,/索引/],
    [b=>b.detector.minimum=.1,/模型/],[b=>b.chrome='private',/参数/],
    [b=>b.labels=[],/额外/],[b=>b.samples[2].boxes=[],/额外/],
    [b=>b.samples.reverse(),/帧号/],[b=>b.samples.pop(),/帧号/],
    [b=>b.samples[1].frame=0,/帧号/],[b=>b.samples[1].ms=33,/时刻/],
    [b=>b.samples.push(b.samples[4]),/多余/],
    [b=>b.samples=b.samples.map(({frame,ms})=>({frame,ms,missing:'inference'})),/没有成功/],
    [b=>b.samples[0].boxes[0].score=.75,/摘要/]
  ]){
    const trace=fixture()
    edit(trace.body)
    assert.throws(()=>check(trace),pattern)
  }
})

test('invalid raw worker boxes and score partitions are refused',()=>{
  for(const edit of [
    r=>r.boxes[0].x=Infinity,r=>r.boxes[0].h=0,r=>r.boxes[0].score=1.1,
    r=>r.boxes.reverse(),r=>r.boxes[0].score=.49,r=>r.weak=[box(.5)],r=>r.weak=[box(.19)],
    r=>r.weak=Array(33).fill(box(.4)),r=>r.boxes[0].person='unknown'
  ]){
    const trace=fixture()
    edit(trace.body.samples[0])
    assert.throws(()=>check(trace),/检测框|额外/)
  }
})

test('input geometry mirrors the camera long-edge limit and grey padding',()=>{
  assert.deepEqual(geometry({width:1080,height:1920}),{
    width:1080,height:1920,scaledWidth:720,scaledHeight:1280,dx:140,dy:0})
  assert.equal(geometry({width:160,height:96}).dy,128)
  assert.throws(()=>geometry({width:8000,height:6000}),/尺寸/)
})
