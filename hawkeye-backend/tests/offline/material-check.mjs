import {createHash} from 'node:crypto'
import {readFileSync,statSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {checkMaterials,MaterialError,parseManifest,scenes,schema} from './materials.mjs'

// A dry run with invented metadata only. These digests do not describe media.
export function example(now=Date.now()){
  const day=86400000
  const time=delta=>new Date(now+delta).toISOString()
  const hash=key=>createHash('sha256').update('example/'+key).digest('hex')
  const id=(prefix,key)=>prefix+'-'+hash(prefix+'/'+key).slice(0,16)
  const batches=['dev','eval'].map((split,index)=>{
    const count=index===0?1:10
    const clips=scenes.flatMap((scene,j)=>Array.from({length:count},(_,k)=>{
      const n=j*count+k
      return {id:id('c',split+n),scene,startMs:n*20000,endMs:(n+1)*20000}
    }))
    return {id:id('b',split),split,camera:id('m','demo'),
      authorization:{ref:'synthetic',status:'active',purpose:'offline-evaluation',controlledView:true,
        participantsCleared:true,audio:false,storage:'local-only',external:false,
        validFrom:time(-3*day),validUntil:time(7*day),deleteAt:time(6*day)},
      sources:[{id:id('v',split),sha256:hash(split),recordedAt:time((index-2)*day),
        durationMs:clips.at(-1).endMs,clips}]}
  })
  return {schema,origin:'synthetic',batches}
}

// Never open a media file from the manifest or echo raw input, filenames or OS errors.
export function readDocuments(files){
  let remaining=8*1024*1024
  return files.map((file,i)=>{
    let text
    try{
      const stat=statSync(file)
      if(!file.endsWith('.json')||!stat.isFile()||stat.size>2*1024*1024||stat.size>remaining)throw Error()
      const bytes=readFileSync(file)
      if(bytes.length!==stat.size)throw Error()
      remaining-=bytes.length
      text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
    }catch{throw new MaterialError('清单 '+(i+1)+' · 需要可读的 UTF-8 .json 文件，单份上限 2 MiB，合计 8 MiB')}
    try{return parseManifest(text)}
    catch(error){throw new MaterialError('清单 '+(i+1)+' · '+error.message)}
  })
}

function main([command,...args]){
  if(command==='example'&&!args.length){
    process.stdout.write(JSON.stringify(example(),null,2)+'\n')
    return
  }
  const strict=args[0]==='--require-eval'
  if(strict)args.shift()
  if(command!=='check'||!args.length||args.some(file=>file.startsWith('--'))){
    console.error('Usage: node tests/offline/material-check.mjs example | check [--require-eval] FILE.json ...')
    process.exitCode=2
    return
  }
  const result=checkMaterials(readDocuments(args))
  process.stdout.write(JSON.stringify(result,null,2)+'\n')
  if(strict&&!result.evalQuotaMet){
    console.error('独立测试集仍有场景缺额，请查看 missing')
    process.exitCode=1
  }
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{main(process.argv.slice(2))}
  catch(error){
    if(!(error instanceof MaterialError))throw error
    console.error(error.message)
    process.exitCode=1
  }
}
