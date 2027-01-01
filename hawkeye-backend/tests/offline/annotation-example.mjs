import {createHash} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {example} from './material-check.mjs'
import {compile} from './video-import.mjs'

export function practice(dir,fixture){
  mkdirSync(dir,{mode:0o700})
  const result=spawnSync(fixture,[dir,'practice'],{timeout:30000,stdio:'ignore'})
  if(result.status!==0)throw Error()
  const doc=example()
  doc.batches.length=1
  const source=doc.batches[0].sources[0]
  source.sha256=createHash('sha256').update(readFileSync(join(dir,'fixture.mp4'))).digest('hex')
  const edges=[0,1000,4300,7800,15000]
  source.durationMs=edges.at(-1)
  source.clips=[0,2,3,4].map((n,i)=>({...source.clips[n],startMs:edges[i],endMs:edges[i+1]}))
  writeFileSync(join(dir,'manifest.json'),JSON.stringify(doc,null,2)+'\n',{flag:'wx',mode:0o600})
  return source.id
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  if(process.argv.length!==3){
    console.error('Usage: node tests/offline/annotation-example.mjs NEW_DIRECTORY')
    process.exitCode=2
  }else{
    const work=mkdtempSync(join(tmpdir(),'hk-practice-'))
    try{
      console.log(practice(resolve(process.argv[2]),compile(work,'VideoFixture')))
    }catch{
      console.error('无法生成合成练习，请检查 Mac 编码器和新目录')
      process.exitCode=1
    }finally{rmSync(work,{recursive:true,force:true})}
  }
}
