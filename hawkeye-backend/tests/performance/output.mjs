import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdir,writeFile} from 'node:fs/promises'
import {cpus,release} from 'node:os'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {baseline} from './baseline.mjs'

const root=fileURLToPath(new URL('../../../',import.meta.url))
const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()

// Rows use only fixed status tokens and numeric fields. Never dump HTTP or browser state.
export async function createRun(kind,environment){
  const id=kind+'-'+randomUUID()
  const dir=join(root,'local','performance',id)
  const experiment={id,baseline,commit:git('rev-parse','HEAD'),
    trackedChanges:!!git('status','--porcelain','--untracked-files=no'),
    platform:process.platform,release:release(),arch:process.arch,cpu:cpus()[0]?.model,node:process.version,...environment}
  if(process.env.HAWKEYE_REGRESSION_ID)experiment.regression=process.env.HAWKEYE_REGRESSION_ID
  await mkdir(dir,{recursive:true,mode:0o700})
  const save=(name,data)=>writeFile(join(dir,name),data,{flag:'wx',mode:0o600})
  await save('experiment.json',JSON.stringify(experiment,null,2)+'\n')
  console.log('Local run: local/performance/'+id)
  return {dir,save}
}

export async function saveRun(kind,environment,rows,summary){
  const {save}=await createRun(kind,environment)
  const columns=Object.keys(rows[0])
  const csv=[columns.join(','),...rows.map(row=>columns.map(k=>row[k]??'').join(','))].join('\n')+'\n'
  await save(kind==='sampling'?'metrics.csv':'events.csv',csv)
  await save('summary.json',JSON.stringify(summary,null,2)+'\n')
}
