import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {closeSync,constants,fstatSync,lstatSync,mkdtempSync,openSync,readSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {readDocuments} from './material-check.mjs'
import {checkMaterials,MaterialError} from './materials.mjs'

function reject(reason){throw new MaterialError('视频 · '+reason)}

export function compile(dir,name){
  const exe=join(dir,name)
  const source=fileURLToPath(new URL('./'+name+'.swift',import.meta.url))
  const run=spawnSync('swiftc',['-parse-as-library','-module-cache-path',join(dir,'modules'),source,'-o',exe],
    {timeout:180000,stdio:'ignore',env:{...process.env,TMPDIR:dir}})
  if(run.status!==0)reject('无法编译本机工具，请检查 macOS 和 Swift 命令行工具')
  return exe
}

function active(deadline){
  if(Date.now()>=deadline)reject('已到清理时间')
}

function identity(stat){
  if(!stat.isFile()||stat.size<12n)reject('需要可读的本地 MP4 普通文件')
  return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join('/')
}

// Hash the entire original before invoking a decoder. Detect replacement and
// in-place changes during both passes without storing a second copy.
export function verifyVideo(path,sha256,deadline){
  if(!/\.mp4$/i.test(path))reject('仅支持 MP4')
  const stat=lstatSync(path,{bigint:true})
  const before=identity(stat)
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const hash=createHash('sha256'),buf=Buffer.alloc(1024*1024)
    let size=0
    while(true){
      active(deadline)
      const n=readSync(fd,buf)
      if(!n)break
      if(size===0&&(n<12||buf.toString('latin1',4,8)!=='ftyp'))reject('需要有效的 MP4 文件头')
      size+=n
      hash.update(buf.subarray(0,n))
    }
    if(BigInt(size)!==stat.size||identity(fstatSync(fd,{bigint:true}))!==before)reject('读取时文件已变化')
    if(hash.digest('hex')!==sha256)reject('原片摘要不匹配')
    return before
  }finally{closeSync(fd)}
}

const failures=new Map([
  [10,'无法完整解码原片或时间轴异常'],[11,'仅支持单一视频轨，不允许音轨或附加轨'],
  [12,'实际时长与清单不符'],[13,'选段内没有显示时刻落入范围的帧'],[14,'已到清理时间']
])

function decode(exe,request){
  active(request.deadlineMs)
  const run=spawnSync(exe,[],{input:JSON.stringify(request),encoding:'utf8',
    timeout:Math.min(1800000,Math.max(1,request.deadlineMs-Date.now())),killSignal:'SIGKILL',
    maxBuffer:8*1024*1024})
  active(request.deadlineMs)
  if(run.status!==0)reject(failures.get(run.status)??'解码中断或超时')
  return JSON.parse(run.stdout)
}

// Load all declarations together even when indexing only one original.
export function importVideo(documents,id,file,reader){
  return readVideo(documents,id,file,{reader}).index
}

export function readVideo(documents,id,file,{reader,timeline=false}={}){
  const {origin,nextDeleteAt}=checkMaterials(documents)
  const source=documents.flatMap(d=>d.batches).flatMap(b=>b.sources).find(s=>s.id===id)
  if(!source)reject('未找到声明的原片编号')
  const deadlineMs=Date.parse(nextDeleteAt)
  const path=resolve(file)
  let work
  try{
    active(deadlineMs)
    const before=verifyVideo(path,source.sha256,deadlineMs)
    if(!reader){
      work=mkdtempSync(join(tmpdir(),'hk-video-'))
      reader=compile(work,'VideoReader')
    }
    active(deadlineMs)
    const unchanged=()=>{
      if(identity(lstatSync(path,{bigint:true}))!==before)reject('导入期间原片已变化')
    }
    unchanged()
    const clips=source.clips.map(({startMs,endMs})=>({startMs,endMs}))
    const {durationMs}=source
    const {width,height,frames,spans,timesMs}=decode(reader,{path,durationMs,deadlineMs,clips,timeline})
    unchanged()
    active(deadlineMs)
    const index={schema:'hawkeye.video.1',origin,sourceId:id,sha256:source.sha256,nextDeleteAt,
      durationMs,width,height,frames,clips:clips.map((clip,i)=>({
        id:source.clips[i].id,...clip,firstFrame:spans[i].firstFrame,frameCount:spans[i].frameCount
      }))}
    return {index,timesMs}
  }catch(error){
    if(error instanceof MaterialError)throw error
    reject('本机读取或解码失败')
  }finally{
    if(work)rmSync(work,{recursive:true,force:true})
  }
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [id,file,...files]=process.argv.slice(2)
  if(!files.length){
    console.error('Usage: node tests/offline/video-import.mjs SOURCE_ID VIDEO.mp4 MANIFEST.json ...')
    process.exitCode=2
  }else{
    try{
      const result=importVideo(readDocuments(files),id,file)
      active(Date.parse(result.nextDeleteAt))
      process.stdout.write(JSON.stringify(result,null,2)+'\n')
    }catch(error){
      console.error(error instanceof MaterialError?error.message:'视频 · 导入失败')
      process.exitCode=1
    }
  }
}
