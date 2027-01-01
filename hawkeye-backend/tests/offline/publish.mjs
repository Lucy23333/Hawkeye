import {linkSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {MaterialError} from './materials.mjs'

export const maxBytes=64*1024*1024

// Publish a complete private file without replacing an existing output.
export function publish(file,result,deadline){
  const bytes=Buffer.from(JSON.stringify(result)+'\n')
  if(bytes.length>maxBytes)throw new MaterialError('输出超过 64 MiB')
  const dir=mkdtempSync(join(dirname(file),'.hk-output-'))
  try{
    const tmp=join(dir,'result')
    writeFileSync(tmp,bytes,{mode:0o600,flag:'wx'})
    if(Date.now()>=deadline)throw new MaterialError('已到清理时间')
    linkSync(tmp,file)
  }finally{rmSync(dir,{recursive:true,force:true})}
}
