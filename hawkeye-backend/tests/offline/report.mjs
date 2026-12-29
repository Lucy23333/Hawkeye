// Write a reproducible report to stdout. Never fall back to reference labels on an import error.
import {readFileSync,statSync} from 'node:fs'
import {analyze,prepare,restore,csv,dwell} from './lab.mjs'

const [batch,file,...extra]=process.argv.slice(2)
if(!['dev','eval'].includes(batch)||extra.length)throw Error('Usage: node tests/offline/report.mjs dev|eval [project.json]')
let labels=null,dwellMs=dwell
if(file!==undefined){
  const stat=statSync(file)
  if(!stat.isFile()||stat.size>128*1024)throw Error('请指定不超过 128 KiB 的标注项目文件')
  const data=restore(readFileSync(file,'utf8'))
  labels=data.labels
  dwellMs=data.dwellMs
}
const run=analyze(prepare(batch,dwellMs),labels)
if(!run.rows.length)throw Error('此批次尚未标注')
process.stdout.write(csv(run))
