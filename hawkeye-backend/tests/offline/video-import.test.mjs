import test,{before,after} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {example} from './material-check.mjs'
import {compile,importVideo} from './video-import.mjs'

const dir=mkdtempSync(join(tmpdir(),'hk-video-test-'))
const video=join(dir,'fixture.mp4'),audio=join(dir,'audio.mp4')
const digest=file=>createHash('sha256').update(readFileSync(file)).digest('hex')
const command=fileURLToPath(new URL('./video-import.mjs',import.meta.url))
const cli=(...args)=>spawnSync(process.execPath,[command,...args],{encoding:'utf8'})
let reader,doc,id
after(()=>rmSync(dir,{recursive:true,force:true}))
before(()=>{
  reader=compile(dir,'VideoReader')
  const fixture=spawnSync(compile(dir,'VideoFixture'),[dir],{timeout:30000})
  assert.equal(fixture.status,0,'Could not generate synthetic MP4 fixtures')
  doc=example()
  const s=doc.batches[0].sources[0]
  id=s.id
  s.sha256=digest(video)
  s.durationMs=1300
  s.clips=s.clips.slice(0,3).map((c,i)=>({...c,startMs:[0,400,1200][i],endMs:[400,1100,1300][i]}))
})

function attempt(change,file=video){
  const d=structuredClone(doc)
  change(d.batches[0].sources[0],d)
  return importVideo([d],id,file,reader)
}

test('variable timestamps, adjacent intervals, a gap and the final frame',()=>{
  const result=importVideo([doc],id,video,reader)
  const s=doc.batches[0].sources[0]
  assert.deepEqual(result,{schema:'hawkeye.video.1',origin:'synthetic',sourceId:id,sha256:digest(video),
    nextDeleteAt:doc.batches[0].authorization.deleteAt,durationMs:1300,width:160,height:96,frames:12,
    clips:s.clips.map(({id,startMs,endMs},i)=>({id,startMs,endMs,firstFrame:[0,3,11][i],frameCount:[3,7,1][i]}))})
  assert.deepEqual(importVideo([doc],id,video,reader),result)
})

test('a frame exactly at an end is excluded even when a longer frame spans the interval',()=>{
  assert.throws(()=>attempt(s=>s.clips[0].startMs=201),/选段内没有/)
  assert.equal(attempt(s=>s.clips[0].startMs=200).clips[0].frameCount,1)
  assert.throws(()=>attempt(s=>s.clips.at(-1).endMs++),/原片范围/)
})

test('all batches and the selected id are checked before opening any video',()=>{
  const missing=join(dir,'missing.mp4')
  assert.throws(()=>attempt((s,d)=>d.batches[1].authorization.status='revoked',missing),/authorization/)
  assert.throws(()=>attempt((s,d)=>d.batches[0].authorization.deleteAt=new Date().toISOString(),missing),/deleteAt/)
  assert.throws(()=>importVideo([doc,doc],id,missing,reader),/重复/)
  assert.throws(()=>importVideo([doc],'unknown',missing,reader),/编号/)
})

test('a wrong file, a silent audio track and a one millisecond mismatch are rejected',()=>{
  assert.throws(()=>importVideo([doc],id,audio,reader),/摘要/)
  assert.throws(()=>attempt(s=>s.sha256=digest(audio),audio),/音轨/)
  assert.throws(()=>attempt(s=>s.durationMs++),/时长/)
  assert.throws(()=>attempt(s=>{s.durationMs--;s.clips.at(-1).endMs--}),/时长/)
})

test('a matching digest does not authorize an unreadable or truncated movie',()=>{
  const bad=join(dir,'short.mp4')
  writeFileSync(bad,readFileSync(video).subarray(0,32))
  assert.throws(()=>attempt(s=>s.sha256=digest(bad),bad),/解码|视频轨/)
  writeFileSync(bad,'not a valid movie')
  assert.throws(()=>attempt(s=>s.sha256=digest(bad),bad),/文件头/)
  const link=join(dir,'link.mp4')
  symlinkSync(video,link)
  assert.throws(()=>importVideo([doc],id,link,reader),/普通文件/)
})

test('decoder rechecks expiration before opening the file',()=>{
  const run=spawnSync(reader,[],{input:JSON.stringify({path:video,durationMs:1300,deadlineMs:Date.now()-1,
    clips:[{startMs:0,endMs:1300}]})})
  assert.equal(run.status,14)
  assert.equal(run.stdout.length,0)
})

test('CLI refuses duplicate keys and bad files without partial output or private values',()=>{
  const file=join(dir,'PRIVATE.json')
  for(const raw of ['{"PRIVATE":1,"PRIVATE":2}',JSON.stringify(doc)]){
    writeFileSync(file,raw)
    const result=cli(id,join(dir,'PRIVATE.mp4'),file)
    assert.equal(result.status,1)
    assert.equal(result.stdout,'')
    assert.doesNotMatch(result.stderr,/PRIVATE|hk-video-|\.mp4|ENOENT|at file:/)
    assert.match(result.stderr,/重复字段|读取/)
  }
  assert.equal(cli().status,2)
})
