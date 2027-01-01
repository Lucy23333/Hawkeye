import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {script} from './build.mjs'
import {readDocuments} from './material-check.mjs'
import {MaterialError} from './materials.mjs'
import {readVideo} from './video-import.mjs'

const asset=name=>new URL(name,import.meta.url)
const read=name=>readFileSync(asset(name),'utf8')

// Only the verified index and presentation timestamps go into the page.
// Neither the declarations nor the media itself are embedded.
export function renderPage(documents,id,video,reader){
  const {index,timesMs}=readVideo(documents,id,video,{reader,timeline:true})
  if(timesMs?.length!==index.frames||timesMs.some((t,i)=>!Number.isFinite(t)||i&&t<=timesMs[i-1]))
    throw new MaterialError('无法取得逐帧时间')
  const crest=read('index.html').match(/<svg [^>]*class="crest">.*?<\/svg>/s)[0]
  const data=JSON.stringify({index,timesMs}).replaceAll('<','\\u003c')
  return read('video-page.html').replace('<!-- crest -->',()=>crest)
    .replace('/* theme */',()=>read('lab.css'))
    .replace('<!-- timing -->',()=>data)
    .replace('src="video-editor.mjs"',()=>`src="${script(asset('video-editor.mjs'))}"`)
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [out,id,video,...files]=process.argv.slice(2)
  if(!out?.endsWith('.html')||!files.length){
    console.error('Usage: node tests/offline/video-page.mjs NEW.html SOURCE_ID VIDEO.mp4 MANIFEST.json ...')
    process.exitCode=2
  }else{
    try{
      const html=renderPage(readDocuments(files),id,video)
      writeFileSync(out,html,{mode:0o600,flag:'wx'})
      console.log('标注页已生成。请用本机 Chrome 打开，选择核验过的原片。')
    }catch(error){
      console.error(error instanceof MaterialError?error.message:'无法生成标注页，请检查本机输入和新文件名')
      process.exitCode=1
    }
  }
}
