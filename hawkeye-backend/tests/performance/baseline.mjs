import {quantile} from '../metrics.mjs'

export const baseline={
  version:'synthetic-1',reference:'fc9c1bda882565b0d7527c403f68146f4b8eb248',
  modelSHA256:'818adc2eb5e33f21c0b34fdfedd6ccf2d5f97e7d99fcc16b206cd3c04d055011',
  rule:{zone:{left:.5,top:0,right:1,bottom:1},hits:3,dwellMs:3000,resetMs:5000,score:.5},
  sampling:{width:1280,height:720,sourceHz:24,shade:114,warmup:2,windowMs:6000,
    cases:[{targetHz:2,tracking:false},{targetHz:5,tracking:true},{targetHz:10,tracking:true}]},
  delivery:{visits:20,stepMs:500,width:640,height:640,previewQuality:.55,captureQuality:.9}
}

// Nearest rank. Missing measurements stay missing, including an entire empty series.
export function distribution(values){
  const series=values.filter(v=>v!=null)
  if(series.some(v=>!Number.isFinite(v)||v<0))throw RangeError('invalid duration')
  return {n:series.length,p50:quantile(series,.5),p95:quantile(series,.95)}
}

// Attribute a detector request to its start, even when it finishes after the window.
export function samplingSummary(rows,start,end){
  if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)throw RangeError('invalid window')
  const samples=rows.filter(r=>r.sampleMs>=start&&r.sampleMs<end)
  const accepted=samples.filter(r=>r.status==='accepted')
  const gaps=samples.slice(1).map((r,i)=>r.sampleMs-samples[i].sampleMs)
  const statuses={accepted:0,stale:0,interrupted:0,failed:0}
  for(const row of samples){
    if(!Object.hasOwn(statuses,row.status))throw Error('unknown result')
    statuses[row.status]++
  }
  const hz=n=>n*1000/(end-start)
  return {start,end,attempts:samples.length,statuses,actualHz:hz(samples.length),acceptedHz:hz(accepted.length),
    intervalMs:distribution(gaps),maxIntervalMs:gaps.length?Math.max(...gaps):null,
    lastFrameMs:samples.at(-1)?.frameMs??null,lastAcceptedMs:accepted.at(-1)?.resultMs??null,
    preprocessMs:distribution(samples.map(r=>r.detectMs-r.sampleMs)),
    detectorMs:distribution(samples.map(r=>r.resultMs==null?null:r.resultMs-r.detectMs)),
    modelMs:distribution(samples.map(r=>r.modelMs))}
}
