import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtemp,rm} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join,win32} from 'node:path'

export function browserArgs(chrome,profile,url,platform=process.platform){
  // Edge's compatibility relaunch can exit the tracked process and leave the profile locked.
  const edge=platform==='win32'&&win32.basename(chrome).toLowerCase()==='msedge.exe'
  const args=['--headless','--disable-background-networking','--no-first-run',
    '--no-proxy-server','--user-data-dir='+profile,url]
  if(edge)args.unshift('--edge-skip-compat-layer-relaunch')
  return args
}

// Serve only the explicitly supplied modules on a disposable loopback origin.
export async function runChrome(html,modules,exercise){
  const chrome=process.env.CHROME_BIN||(process.platform==='darwin'
    ?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'google-chrome')
  let resolve,reject
  const promise=new Promise((ok,fail)=>{resolve=ok;reject=fail})
  const server=createServer((req,res)=>{
    if(modules.has(req.url)){
      const type=req.url.endsWith('.wasm')?'application/wasm':
        req.url.endsWith('.onnx')?'application/octet-stream':'text/javascript; charset=utf-8'
      return res.writeHead(200,{'Content-Type':type}).end(modules.get(req.url))
    }
    if(req.url==='/')return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(
      html.replace('</body>',`<script type="module">(${exercise})().then(result=>fetch('/pass',{method:'POST',body:JSON.stringify(result)}),e=>fetch('/fail',{method:'POST',body:String(e)}))</script></body>`))
    if(req.url==='/pass'){
      let result=''
      req.on('data',data=>{result+=data})
      req.on('end',()=>resolve(result))
    }
    if(req.url==='/fail'){
      let message=''
      req.on('data',data=>{message+=data})
      req.on('end',()=>reject(Error(message)))
    }
    res.writeHead(204).end()
  })
  const profile=await mkdtemp(join(tmpdir(),'hawkeye-chrome-'))
  let child,closed,timer
  try{
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const url='http://127.0.0.1:'+server.address().port+'/'
    child=spawn(chrome,browserArgs(chrome,profile,url),{stdio:'ignore'})
    closed=new Promise(done=>child.once('close',done))
    child.once('error',reject)
    child.once('exit',()=>reject(Error('Chrome exited before the test completed')))
    timer=setTimeout(()=>reject(Error('Chrome test timed out')),20000)
    return await promise
  }finally{
    clearTimeout(timer)
    child?.kill()
    server.close()
    server.closeAllConnections()
    await closed
    await rm(profile,{recursive:true,force:true,maxRetries:3})
  }
}
