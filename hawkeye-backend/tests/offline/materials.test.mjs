import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {settings,restore} from './lab.mjs'
import {checkMaterials,MaterialError,parseManifest,scenes} from './materials.mjs'
import {example} from './material-check.mjs'

const now=Date.parse('2027-01-01T12:00:00.000Z')
const fixture=()=>example(now)
const check=(...docs)=>checkMaterials(docs,now)
const parts=doc=>doc.batches.map(batch=>({...doc,batches:[batch]}))
function invalid(edit,reason=MaterialError){
  const doc=fixture(),[dev,batch]=doc.batches,source=batch.sources[0]
  edit(doc,batch,source,source.clips[0],dev)
  assert.throws(()=>check(doc),reason)
}

test('synthetic groups use the offline scene vocabulary and never add recorded clips',()=>{
  const doc=fixture(),result=check(parseManifest(JSON.stringify(doc)))
  assert.deepEqual(scenes,settings.scenes)
  assert.equal(result.origin,'synthetic')
  assert.equal(result.recordedEvalClips,0)
  assert.equal(result.groups.dev.clips,5)
  assert.equal(result.groups.eval.clips,50)
  assert.equal(result.groups.eval.durationMs,1000000)
  for(const scene of scenes)assert.equal(result.groups.eval.scenes[scene],10)
  assert.equal(result.evalQuotaMet,true)
  assert.deepEqual(check(...parts(doc).reverse()),result)
  assert.throws(()=>restore(JSON.stringify(doc)))
})

test('coverage is by evaluation scene, never by total or training counts',()=>{
  const doc=fixture(),clips=doc.batches[1].sources[0].clips
  clips[0].scene='stay'
  clips[1].scene='other'
  const result=check(doc)
  assert.equal(result.groups.eval.clips,50)
  assert.equal(result.groups.eval.scenes.stay,11)
  assert.equal(result.groups.eval.scenes.other,1)
  assert.equal(result.missing.empty,2)
  assert.equal(result.evalQuotaMet,false)
  assert.equal(check(parts(doc)[0]).missing.empty,10)
})

test('declarations for recorded inputs require references and cannot join synthetic batches',()=>{
  const [dev,evalDoc]=parts(fixture())
  evalDoc.origin='recorded'
  assert.throws(()=>check(evalDoc),/ref/)
  evalDoc.batches[0].authorization.ref='a-0123456789abcdef'
  assert.equal(check(evalDoc).recordedEvalClips,50)
  assert.throws(()=>check(dev,evalDoc),/分开/)
  invalid((_,b)=>b.authorization.ref='a-0123456789abcdef')
})

test('authorization is explicit and fails closed on revocation or expanded use',()=>{
  for(const [key,value] of Object.entries({status:'revoked',controlledView:false,participantsCleared:'true',
    storage:'shared',audio:true,external:1,purpose:'training'})){
    invalid((_,b)=>b.authorization[key]=value,/authorization/)
    invalid((_,b)=>delete b.authorization[key],/缺少字段/)
  }
})

test('authorization covers capture through cleanup, deadlines are exclusive and UTC',()=>{
  const doc=fixture(),auth=doc.batches[1].authorization
  const iso=ms=>new Date(ms).toISOString()
  auth.deleteAt=iso(now+1)
  assert.equal(check(doc).nextDeleteAt,auth.deleteAt)
  assert.throws(()=>checkMaterials([doc],now+1),/deleteAt/)
  for(const [key,value] of [['validFrom',iso(now+1)],['validFrom',iso(now-500)],['validUntil',iso(now)],
    ['deleteAt',iso(now-1)],['deleteAt',iso(now+8*86400000)],['deleteAt','2027-02-30T00:00:00.000Z'],
    ['validFrom','2026-12-31'],['validUntil',null]])invalid((_,b)=>b.authorization[key]=value)
  invalid((_,b,s)=>s.recordedAt=iso(now-s.durationMs+1),/recordedAt/)
})

test('batch, original recording, digest and clip cannot leak across separate files',()=>{
  for(const change of [
    (a,b)=>b.id=a.id,
    (a,b)=>b.sources[0].id=a.sources[0].id,
    (a,b)=>b.sources[0].sha256=a.sources[0].sha256,
    (a,b)=>b.sources[0].clips[0].id=a.sources[0].clips[0].id
  ]){
    const doc=fixture()
    change(...doc.batches)
    assert.throws(()=>check(...parts(doc)),/重复/)
  }
  invalid((_,b,s,c)=>c.id=s.clips[1].id,/重复/)
})

test('a different digest cannot hide overlapping dev and eval recordings on the same camera',()=>{
  const doc=fixture(),[dev,batch]=doc.batches
  const source=dev.sources[0],end=Date.parse(source.recordedAt)+source.durationMs
  batch.sources[0].recordedAt=new Date(end-1).toISOString()
  assert.throws(()=>check(...parts(doc).reverse()),/跨组重叠/)
  batch.sources[0].recordedAt=new Date(end).toISOString()
  assert.equal(check(doc).evalQuotaMet,true)
})

test('no personal details, file paths, labels, predictions or unrecognized properties',()=>{
  for(const key of ['personName','url','filename','windows','prediction','__proto__']){
    invalid((_,b,s,c)=>Object.defineProperty(c,key,{enumerable:true,value:'private'}),/未允许/)
  }
  invalid(doc=>doc.schema='hawkeye.synthetic.1')
  invalid((_,b)=>b.id='b-../clip')
  invalid((_,b)=>b.camera='m-0123456789ABCDEF')
  invalid((_,b)=>b.split='train')
  invalid((_,b,s)=>s.sha256='x'.repeat(64))
  invalid((_,b,s,c)=>c.scene='constructor')
})

test('half-open integer offsets permit adjacency but reject overlap and overflow',()=>{
  for(const start of [-1,0.1,'100',20000,Number.MAX_SAFE_INTEGER+1])invalid((_,b,s,c)=>c.startMs=start)
  invalid((_,b,s,c)=>c.endMs=s.clips[1].startMs+1)
  invalid((_,b,s)=>s.clips.at(-1).endMs=s.durationMs+1)
  invalid((_,b,s)=>s.clips.reverse())
  invalid((_,b,s)=>s.durationMs=0)
  invalid((_,b,s)=>s.clips=[])
  invalid((_,b)=>b.sources=[])
  invalid(doc=>doc.batches=[])
  assert.throws(()=>check(),MaterialError)
})

test('ambiguous JSON with repeated fields is rejected, including escaped spellings',()=>{
  assert.throws(()=>parseManifest('{"external":true,"external":false}'),/重复/)
  assert.throws(()=>parseManifest('{"a":[{"audio":true,"audi\\u006f":false}]}'),/重复/)
  assert.throws(()=>parseManifest('{"incomplete":'),/JSON/)
  assert.deepEqual(parseManifest('{"text":"a:b","list":[1,2]}'),{text:'a:b',list:[1,2]})
})

function cli(t){
  const file=fileURLToPath(new URL('material-check.mjs',import.meta.url))
  const cwd=mkdtempSync(join(tmpdir(),'hk-materials-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  return {
    run:(...args)=>spawnSync(process.execPath,[file,...args],{cwd,encoding:'utf8'}),
    save:(name,value)=>writeFileSync(join(cwd,name),value)
  }
}

test('CLI separates incomplete coverage from invalid input, checks files jointly',t=>{
  const {run,save}=cli(t)
  const generated=run('example')
  assert.equal(generated.status,0)
  const [dev,evalDoc]=parts(JSON.parse(generated.stdout))
  save('dev.json',JSON.stringify(dev))
  save('eval.json',JSON.stringify(evalDoc))
  const ok=run('check','--require-eval','dev.json','eval.json')
  assert.equal(ok.status,0)
  assert.equal(JSON.parse(ok.stdout).recordedEvalClips,0)
  assert.equal(run('check','dev.json').status,0)
  const partial=run('check','--require-eval','dev.json')
  assert.equal(partial.status,1)
  assert.equal(JSON.parse(partial.stdout).missing.stay,10)
  assert.equal(run('check','eval.json','eval.json').status,1)
  assert.equal(run('check').status,2)
})

test('CLI errors do not print supplied paths, arbitrary keys or field values',t=>{
  const {run,save}=cli(t)
  save('secret.json','{"secret":')
  save('extra.json',JSON.stringify({...example(),secret:'private'}))
  save('utf8.json',Buffer.from([0xff]))
  save('large.json',Buffer.alloc(2*1024*1024+1))
  for(const name of ['secret.json','private.json','extra.json','utf8.json','large.json']){
    const result=run('check',name)
    assert.equal(result.status,1)
    assert.equal(result.stdout,'')
    assert.doesNotMatch(result.stderr,/secret|private|\.json:|Error:| at /)
  }
})
