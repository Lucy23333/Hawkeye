import {spawn} from 'node:child_process'
import {createRequire} from 'node:module'
import {lstatSync,mkdtempSync,readFileSync,rmSync,writeFileSync,linkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual} from 'node:util'
import {MaterialError,checkMaterials,parseManifest} from './materials.mjs'
import {readDocuments} from './material-check.mjs'
import {compile,readVideo,verifyVideo} from './video-import.mjs'
import {checkTrace,digest,fail,geometry,schedule,seal} from './detections.mjs'

const maxBytes=64*1024*1024
const read=name=>readFileSync(new URL(name,import.meta.url))

// Serve the exact bytes whose hashes are recorded. No network listener, media
// URL, filesystem mount, production origin or credentials in the browser.
export function bundle(index){
  const routes=new Map(),hashes={}
  for(const name of ['frame-detector.mjs','inference.mjs','worker.mjs','detection.mjs','ort.wasm.min.mjs',
    'ort-wasm-simd-threaded.mjs','ort-wasm-simd-threaded.wasm','yolov8n.onnx']){
    const body=read(name==='frame-detector.mjs'?name:'../../web/vision/'+name)
    hashes[name]=digest(body)
    const contentType=name.endsWith('.mjs')?'text/javascript':name.endsWith('.wasm')?'application/wasm':'application/octet-stream'
    routes.set('/vision/'+name,{body,contentType})
  }
  hashes['VideoReader.swift']=digest(read('VideoReader.swift'))
  const detector={model:'yolov8n.onnx',hashes,provider:'wasm',threads:1,preprocess:'bgra-canvas-1280.1',
    geometry:geometry(index),input:640,pad:114,layout:'RGB CHW /255',coordinates:'input-xywh-top-left',
    classId:0,minimum:.2,strong:.5,nmsIoU:.45,weakLimit:32,sampling:'all-selected-pts'}
  return {routes,detector}
}

export async function infer(bundle,frames,deadline){
  const {chromium}=createRequire(import.meta.url)('playwright-core')
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args:['--disable-background-networking','--no-proxy-server']})
  let timer
  function expire(){
    const remaining=deadline-Date.now()
    if(remaining<=0)void browser.close().catch(()=>{})
    else timer=setTimeout(expire,Math.min(remaining,2147483647))
  }
  expire()
  try{
    const page=await browser.newPage({offline:true,serviceWorkers:'block'})
    const origin='http://127.0.0.1'
    let pixels
    await page.route('**/*',route=>{
      const url=new URL(route.request().url())
      if(url.origin!==origin)return route.abort()
      if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<!doctype html><body></body>'})
      if(url.pathname==='/pixels'&&pixels){
        const body=pixels
        pixels=null
        return route.fulfill({contentType:'application/octet-stream',body})
      }
      const file=bundle.routes.get(url.pathname)
      return file?route.fulfill(file):route.abort()
    })
    await page.goto(origin)
    await page.evaluate(async geometry=>{
      const {start}=await import('/vision/frame-detector.mjs')
      window.detect=await start(geometry)
    },bundle.detector.geometry)
    const samples=[]
    let size=0
    for await(const {frame,ms,data} of frames){
      if(Date.now()>=deadline)fail('已到清理时间')
      pixels=data
      const result=await page.evaluate(()=>window.detect())
      if(pixels)fail('画面未读取')
      const sample={frame,ms,...result}
      size+=JSON.stringify(sample).length+1
      if(size>maxBytes)fail('序列超过 64 MiB')
      samples.push(sample)
    }
    return {samples,chrome:browser.version()}
  }catch(error){
    if(Date.now()>=deadline)fail('已到清理时间')
    throw error
  }finally{
    clearTimeout(timer)
    await browser.close()
  }
}

// Bounded pipe with backpressure. The Swift reader checks the complete sample
// table again. Never turn a truncated decode or a wrong frame into an empty row.
export async function* decodeFrames(reader,path,video){
  const {index}=video
  const {width,height,durationMs,clips}=index
  const deadlineMs=Date.parse(index.nextDeleteAt)
  const child=spawn(reader,[],{stdio:['pipe','pipe','ignore']})
  const done=new Promise(resolve=>{
    child.once('error',()=>resolve(-1))
    child.once('close',resolve)
  })
  child.stdin.on('error',()=>child.kill())
  child.stdin.end(JSON.stringify({path,deadlineMs,durationMs,clips,stream:true}))
  const expected=schedule(video),length=16+4*width*height
  let packet=Buffer.allocUnsafe(length),used=0
  try{
    for await(const chunk of child.stdout){
      for(let pos=0;pos<chunk.length;){
        const n=chunk.copy(packet,used,pos)
        used+=n
        pos+=n
        if(used!==length)continue
        const point=expected.next().value
        if(!point||packet.readBigUInt64LE()!==BigInt(point.frame)||packet.readDoubleLE(8)!==point.ms)
          fail('解码画面和原片时刻不匹配')
        yield {...point,data:packet.subarray(16)}
        used=0
        packet=Buffer.allocUnsafe(length)
      }
    }
    if(await done!==0||used||!expected.next().done)fail('逐帧解码失败，请检查原片方向和时间轴')
  }finally{
    child.kill()
    await done
  }
}

function load(file){
  try{
    const stat=lstatSync(file)
    if(!stat.isFile()||stat.size>maxBytes)throw Error()
    const bytes=readFileSync(file)
    if(bytes.length!==stat.size)throw Error()
    return parseManifest(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
  }catch{fail('需要无重复字段的 UTF-8 序列 JSON，文件不超过 64 MiB')}
}

function publish(file,trace,deadline){
  const bytes=Buffer.from(JSON.stringify(trace)+'\n')
  if(bytes.length>maxBytes)fail('序列超过 64 MiB')
  const dir=mkdtempSync(join(dirname(file),'.hk-freeze-'))
  try{
    const tmp=join(dir,'trace')
    writeFileSync(tmp,bytes,{mode:0o600,flag:'wx'})
    if(Date.now()>=deadline)fail('已到清理时间')
    linkSync(tmp,file)
  }finally{rmSync(dir,{recursive:true,force:true})}
}

export async function run([mode,file,id,input,...files],reader){
  if(!['freeze','check'].includes(mode)||!file?.endsWith('.json')||!files.length){
    console.error('Usage: node tests/offline/freeze.mjs (freeze NEW.json | check TRACE.json) SOURCE_ID VIDEO.mp4 MANIFEST.json ...')
    return 2
  }
  const create=mode==='freeze'
  if(create&&lstatSync(file,{throwIfNoEntry:false}))fail('请指定未占用的新文件')
  const docs=readDocuments(files),path=resolve(input)
  checkMaterials(docs)
  const work=reader?null:mkdtempSync(join(tmpdir(),'hk-freeze-'))
  try{
    reader??=compile(work,'VideoReader')
    const video=readVideo(docs,id,path,{reader,timeline:true})
    const {index}=video,deadline=Date.parse(index.nextDeleteAt)
    const model=bundle(index)
    let trace
    if(create){
      const before=verifyVideo(path,index.sha256,deadline)
      const {samples,chrome}=await infer(model,decodeFrames(reader,path,video),deadline)
      if(verifyVideo(path,index.sha256,deadline)!==before)fail('推理期间原片已变化')
      trace=seal(index,model.detector,chrome,samples)
    }else trace=load(file)
    const result=checkTrace(trace,video,model.detector)
    const current=readDocuments(files)
    checkMaterials(current)
    if(!isDeepStrictEqual(current,docs))fail('清单已变化，请重新核对')
    if(create)publish(file,trace,deadline)
    return result
  }finally{if(work)rmSync(work,{recursive:true,force:true})}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    const result=await run(process.argv.slice(2))
    if(typeof result==='number')process.exitCode=result
    else console.log(JSON.stringify(result))
  }catch(error){
    console.error(error instanceof MaterialError?error.message:'检测序列 · 请检查本机 Chrome、playwright-core、模型和文件')
    process.exitCode=1
  }
}
