import {createInterface} from 'node:readline'
import {closeSync,openSync,readFileSync,lstatSync,unlinkSync,writeFileSync} from 'node:fs'
import {isDeepStrictEqual} from 'node:util'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {readDocuments} from './material-check.mjs'
import {MaterialError,checkMaterials,parseManifest} from './materials.mjs'
import {importVideo,verifyVideo} from './video-import.mjs'
import {checkProject,checkVisits,newProject,visit} from './annotations.mjs'

const maxBytes=8*1024*1024
function fail(message){throw new MaterialError('标注 · '+message)}

export function loadProject(file){
  try{
    const stat=lstatSync(file)
    if(!file.endsWith('.json')||!stat.isFile()||stat.size>maxBytes)throw Error()
    const bytes=readFileSync(file)
    if(bytes.length!==stat.size)throw Error()
    return parseManifest(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
  }catch{fail('需要无重复字段的 UTF-8 项目 JSON，文件不超过 8 MiB')}
}

function save(file,project){
  const data=JSON.stringify(project)+'\n'
  if(Buffer.byteLength(data)>maxBytes)fail('项目超过 8 MiB，无法保存')
  let fd
  try{
    fd=openSync(file,'wx',0o600)
    writeFileSync(fd,data)
  }catch{
    if(fd!==undefined)unlinkSync(file)
    fail('无法创建项目，请指定未占用的新文件')
  }finally{if(fd!==undefined)closeSync(fd)}
}

function describe(project,i){
  const {startMs,endMs}=project.index.clips[i]
  const {visits}=project.labels[i]
  const state=visits===null?'未标注':!visits.length?'确认无人入区':
    visits.map(v=>'['+v.enterMs+', '+v.exitMs+') '+(v.shouldAlert?'应报':'短停')).join('，')
  return '片段 '+(i+1)+'  ['+startMs+', '+endMs+') ms  '+state
}

// A command replaces one entire clip. Validate first, so a typo never erases prior work.
export function edit(project,line){
  const [number,...args]=line.trim().split(/\s+/)
  const i=Number(number)-1
  const clip=project.index.clips[i]
  if(!/^[1-9]\d*$/.test(number)||!clip)fail('片段序号无效')
  let visits=[]
  if(args.length===1&&args[0]==='reset')visits=null
  else if(!(args.length===1&&args[0]==='empty')){
    if(!args.length||args.length%2||args.some(x=>!/^\d+$/.test(x)))fail('需要成对的入区和离区毫秒数')
    for(let j=0;j<args.length;j+=2)visits.push(visit(Number(args[j]),Number(args[j+1])))
    checkVisits(clip,visits)
  }
  project.labels[i].visits=visits
  return describe(project,i)
}

async function collect(project,input,log){
  const list=()=>project.labels.forEach((_,i)=>log(describe(project,i)))
  list()
  log('逐行输入「片段序号 入区毫秒 离区毫秒 …」，时间以原片为准。多次出入写在同一行。')
  log('序号加 empty 确认无人入区，reset 清除。list 查看，save 存草稿，finish 完成，quit 放弃。')
  const lines=createInterface({input,crlfDelay:Infinity,terminal:false})
  const deadline=Date.parse(project.index.nextDeleteAt)
  let timer
  function monitor(){
    const left=deadline-Date.now()
    if(left<=0)lines.close()
    else timer=setTimeout(monitor,Math.min(left,2147483647))
  }
  try{
    if(Date.now()>=deadline)fail('已到清理时间')
    monitor()
    for await(const raw of lines){
      if(Date.now()>=deadline)fail('已到清理时间')
      const line=raw.trim()
      if(!line)continue
      if(line==='quit')return null
      if(line==='list'){list();continue}
      try{
        if(line==='save'||line==='finish'){
          checkProject(project,project.index,{complete:line==='finish'})
          return line
        }
        log(edit(project,line))
      }catch(error){
        if(!input.isTTY||!(error instanceof MaterialError))throw error
        log(error.message)
      }
    }
    fail(Date.now()>=deadline?'已到清理时间':'未确认保存，项目未写入')
  }finally{
    clearTimeout(timer)
    lines.close()
  }
}

export async function run(args,{input=process.stdin,log=console.error,reader}={}){
  const [mode,file,...rest]=args
  const draft=mode==='resume'?rest.shift():undefined
  const [id,video,...files]=rest
  if(!['new','resume','check'].includes(mode)||!file?.endsWith('.json')||!files.length){
    log('Usage: node tests/offline/annotate.mjs (new OUT.json | resume OUT.json DRAFT.json | check PROJECT.json) SOURCE_ID VIDEO.mp4 MANIFEST.json ...')
    return 2
  }
  if(mode!=='check'&&lstatSync(file,{throwIfNoEntry:false}))fail('请指定未占用的新文件')
  const docs=readDocuments(files)
  const index=importVideo(docs,id,video,reader)
  const project=mode==='new'?newProject(index):loadProject(draft??file)
  checkProject(project,index)
  const action=mode==='check'?'check':await collect(project,input,log)
  if(!action)return 0
  // Reopen the declarations after a potentially long manual session. A changed
  // source, split or consent requires starting a freshly verified session.
  const current=readDocuments(files)
  checkMaterials(current)
  if(!isDeepStrictEqual(current,docs))fail('清单已变化，请重新核对')
  if(action!=='check')verifyVideo(resolve(video),index.sha256,Date.parse(index.nextDeleteAt))
  const result=checkProject(project,index,{complete:action!=='save'})
  if(action!=='check')save(file,project)
  return result
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    const result=await run(process.argv.slice(2))
    if(typeof result==='number')process.exitCode=result
    else process.stdout.write(JSON.stringify(result)+'\n')
  }catch(error){
    console.error(error instanceof MaterialError?error.message:'标注 · 无法读取或保存')
    process.exitCode=1
  }
}
