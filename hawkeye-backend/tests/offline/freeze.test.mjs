import test,{before,after} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,statSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {example} from './material-check.mjs'
import {compile,readVideo} from './video-import.mjs'
import {bundle,decodeFrames,infer,run as freeze} from './freeze.mjs'
import {newProject,visit} from './annotations.mjs'
import {run as replay} from './replay.mjs'

const dir=mkdtempSync(join(tmpdir(),'hk-freeze-test-'))
const video=join(dir,'fixture.mp4'),audio=join(dir,'audio.mp4')
const digest=file=>createHash('sha256').update(readFileSync(file)).digest('hex')
let reader,doc,id,writer
after(()=>rmSync(dir,{recursive:true,force:true}))
before(()=>{
  reader=compile(dir,'VideoReader')
  writer=compile(dir,'VideoFixture')
  const fixture=spawnSync(writer,[dir],{timeout:30000})
  assert.equal(fixture.status,0,'Could not generate synthetic MP4 fixtures')
  doc=example()
  const s=doc.batches[0].sources[0]
  id=s.id
  s.sha256=digest(video)
  s.durationMs=1300
  s.clips=s.clips.slice(0,3).map((c,i)=>({...c,startMs:[0,400,1200][i],endMs:[400,1100,1300][i]}))
})

test('freeze every selected VFR frame twice with the bundled Chrome detector and recheck without inference',async()=>{
  const manifest=join(dir,'all.json'),out=join(dir,'frozen.json'),other=join(dir,'again.json')
  writeFileSync(manifest,JSON.stringify(doc))
  const apply=(mode,file=out,mp4=video)=>freeze([mode,file,id,mp4,manifest],reader)
  const result=await apply('freeze')
  assert.deepEqual(result,{frames:11,empty:11,missing:0,boxes:0,weak:0,sha256:result.sha256})
  assert.deepEqual(await apply('check'),result)
  assert.deepEqual(await apply('freeze',other),result)
  assert.equal(digest(out),digest(other))
  assert.equal(statSync(out).mode&0o777,0o600)
  const raw=readFileSync(out,'utf8'),{body}=JSON.parse(raw)
  assert.doesNotMatch(raw,/fixture|\.mp4|authorization|scene|split|labels|shouldAlert|PRIVATE/)
  assert.deepEqual(body.samples.map(r=>[r.frame,r.ms]),
    [[0,0],[1,100],[2,200],[3,400],[4,500],[5,600],[6,700],[7,800],[8,900],[9,1000],[11,1200]])
  assert.equal(body.detector.hashes['yolov8n.onnx'],digest(new URL('../../web/vision/yolov8n.onnx',import.meta.url)))
  const project=join(dir,'labels.json'),report=join(dir,'report.json')
  const labels=newProject(body.index)
  const play=()=>replay([report,project,out,'0.5,0,1,1',id,video,manifest],reader)
  writeFileSync(project,JSON.stringify(labels))
  assert.throws(play,/未标注/)
  assert.ok(!existsSync(report))
  labels.labels.forEach(label=>label.visits=[])
  labels.labels[1].visits=[visit(400,1100)]
  writeFileSync(project,JSON.stringify(labels))
  const summary=play()
  const saved=JSON.parse(readFileSync(report))
  assert.deepEqual(saved.summary,summary)
  assert.equal(saved.detections.sha256,result.sha256)
  assert.equal(saved.labels.visits,1)
  assert.equal(saved.split,'dev')
  assert.equal(saved.summary.A.total,0)
  assert.equal(saved.summary.D.recall,null)
  assert.equal(statSync(report).mode&0o777,0o600)
  assert.throws(play,/新文件/)
  assert.doesNotMatch(JSON.stringify(saved),/fixture|\.mp4|authorization|scene|PRIVATE|camera/)
  await assert.rejects(apply('freeze'),/新文件/)
  await assert.rejects(apply('check',out,audio),/摘要/)
  assert.equal(readFileSync(out,'utf8'),raw)
  writeFileSync(other,raw.replace('"frame":0','"frame":0,"frame":0'))
  await assert.rejects(apply('check',other),/重复/)
  const changed=structuredClone(doc)
  changed.batches[0].sources[0].clips[0].startMs=1
  writeFileSync(manifest,JSON.stringify(changed))
  await assert.rejects(apply('check'),/索引/)
  changed.batches[1].authorization.status='revoked'
  writeFileSync(manifest,JSON.stringify(changed))
  await assert.rejects(apply('check'),/authorization/)
})

// Replace only the runtime in this disposable context. Force an error on a
// specific input shade, then require a fresh worker to process the next frame.
test('known pixels cross the real worker boundary, a failed frame stays missing and the next recovers',async()=>{
  const media=readVideo([doc],id,video,{reader,timeline:true})
  const model=bundle(media.index)
  model.routes.get('/vision/ort.wasm.min.mjs').body=`
    export const env={wasm:{}}
    export class Tensor {constructor(_,data){this.data=data}}
    export const InferenceSession={create:async()=>({
      inputNames:['input'],outputNames:['output'],
      run({input}){
        const at=(x,y)=>Math.round(255*input.data[y*640+x])
        const shade=at(320,320)
        if(at(320,20)!==114||Math.abs(shade-40)<8)throw Error()
        const data=new Float32Array(168)
        data.set([shade+15,400,280,280,20,40,30,50,.75,.25])
        return {output:{data,dims:[1,84,2]}}
      }
    })}
  `
  const frames=decodeFrames(reader,video,media)
  const {samples}=await infer(model,frames,Date.parse(media.index.nextDeleteAt))
  assert.deepEqual(samples[2],{frame:2,ms:200,missing:'inference'})
  assert.equal(samples[3].ms,400)
  assert.equal(samples.length,11)
  for(const row of samples.filter(r=>r.frame!==2)){
    assert.ok(Math.abs(row.boxes[0].x-(20*row.frame+5))<8)
    assert.equal(row.boxes[0].score,.75)
    assert.deepEqual(row.weak,[{x:380,y:255,w:40,h:50,score:.25}])
  }
})

test('a second pass with inconsistent presentation time cannot emit a trace',async()=>{
  const media=readVideo([doc],id,video,{reader,timeline:true})
  media.timesMs[2]++
  await assert.rejects(Array.fromAsync(decodeFrames(reader,video,media)),/解码画面/)
})

test('1001 ms belongs to the right clip while adjacent sub-millisecond frames retain their PTS',async()=>{
  const root=mkdtempSync(join(dir,'precision-')),path=join(root,'fixture.mp4')
  assert.equal(spawnSync(writer,[root,'precision'],{timeout:30000}).status,0)
  const d=structuredClone(doc),s=d.batches[0].sources[0]
  s.sha256=digest(path)
  s.clips.length=2
  s.clips[0].endMs=s.clips[1].startMs=1001
  const media=readVideo([d],id,path,{reader,timeline:true})
  assert.deepEqual(media.index.clips.map(c=>c.frameCount),[3,2])
  const points=await Array.fromAsync(decodeFrames(reader,path,media),r=>r.ms)
  assert.equal(points[3],1001)
  assert.ok(points[2]<1001&&points[2]>1000.96&&points[4]>1001&&points[4]<1001.04)
  assert.deepEqual(points,media.timesMs)
})
