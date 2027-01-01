// Embed only the fixed local module graph so file:// needs neither a server nor network access.
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {resolve} from 'node:path'

const read=url=>readFileSync(url,'utf8')
const asset=name=>new URL(name,import.meta.url)
export function script(url){
  const code=read(url).replace(/from '([.][^']+\.mjs)'/g,(_,path)=>"from '"+script(new URL(path,url))+"'")
  return 'data:text/javascript;base64,'+Buffer.from(code).toString('base64')
}
export function render(){
  return read(asset('index.html')).replace('/* theme */',()=>read(asset('lab.css')))
    .replace('src="app.mjs"',()=>`src="${script(asset('app.mjs'))}"`)
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const dir=asset('../../../local/')
  const output=new URL('hawkeye-lab-0.11.html',dir)
  mkdirSync(dir,{recursive:true})
  writeFileSync(output,render())
  console.log(fileURLToPath(output))
}
