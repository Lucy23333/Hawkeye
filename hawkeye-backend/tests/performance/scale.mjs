// The parent owns the private socket, empty schemas and all transient files.
import assert from 'node:assert/strict'
import {readFile,writeFile} from 'node:fs/promises'
import {createRun} from './output.mjs'
import {header,summarizeScale,readScale,scaleHTML} from './scale-report.mjs'

assert.match(process.cwd(),/^\/private\/tmp\/hk-suite\.[\w]+$/)
const rows=Number(process.argv[2])
const read=path=>readFile(path,'utf8')
const [events,history,tasks,poolBytes]=(await read('counts.tsv')).trim().split('\t').map(Number)
assert.deepEqual([events,history,tasks],[rows,rows,3*rows/20])
const samples=JSON.parse(await read('samples.json'))
const summary=summarizeScale(samples)
const indexBuildNs=JSON.parse(await read('index-build.json'))
const {dir,save}=await createRun('scale',{scaleVersion:1,rows,history,tasks,poolBytes,indexBuildNs,
  go:process.argv[3],mysql:process.argv[4],schema:'001_init.sql + EnsureTaskSchema',devices:10,rounds:20,parallel:4})
await save('plans.json',await read('plans.json'))
await save('samples.csv',header+'\n'+samples.map(x=>[x.mode,x.name,x.round,x.ns].join(',')).join('\n')+'\n')
await save('summary.json',JSON.stringify(summary,null,2)+'\n')
const dirs=rows===10000?[]:JSON.parse(await read('scale-dirs.json'))
dirs.push(dir)
const runs=await Promise.all(dirs.map(readScale))
await save('report.html',scaleHTML(runs))
await writeFile('scale-dirs.json',JSON.stringify(dirs))
console.log('Scale reconciliation PASS',rows,summary)
