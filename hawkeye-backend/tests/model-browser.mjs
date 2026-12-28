import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {runChrome} from './chrome.mjs'

// A local runtime smoke test, independent of the mock detector in health-browser.
// Two synthetic empty frames exercise session creation and reuse, not accuracy.
async function exercise(){
  const {LocalDetector}=await import('/vision/inference.mjs')
  const {restMs}=await import('/vision/detection.mjs')
  const detector=new LocalDetector()
  const pixels=shade=>{
    const data=new Uint8ClampedArray(640*640*4).fill(shade)
    for(let i=3;i<data.length;i+=4)data[i]=255
    return data.buffer
  }
  try{
    await detector.start()
    for(const shade of [0,114]){
      const {boxes}=await detector.detect(pixels(shade))
      if(boxes.length)throw Error('unexpected empty scene result')
    }
    const target=Number(document.body.dataset.rate)
    if(!target)return
    let frames=0,oldest=0,falsePositives=0
    const begin=performance.now()
    while(performance.now()-begin<5000){
      const start=performance.now()
      const {boxes}=await detector.detect(pixels(114))
      const elapsed=performance.now()-start
      frames++
      falsePositives+=boxes.length
      oldest=Math.max(oldest,elapsed)
      await new Promise(resolve=>setTimeout(resolve,restMs(elapsed,false,target)))
    }
    return {target,frames,actualHz:frames*1000/(performance.now()-begin),maxLatencyMs:oldest,falsePositives}
  }finally{detector.close()}
}

test('Chrome runs the bundled ONNX worker twice on blank frames',async()=>{
  const modules=new Map()
  for(const file of ['worker.mjs','inference.mjs','detection.mjs','ort.wasm.min.mjs','ort-wasm-simd-threaded.mjs',
    'ort-wasm-simd-threaded.wasm','yolov8n.onnx']){
    modules.set('/vision/'+file,await readFile(new URL('../web/vision/'+file,import.meta.url)))
  }
  const hz=Number(process.env.HAWKEYE_BENCH_FPS||0)
  if(![0,2,5,10].includes(hz))throw Error('expected 2, 5 or 10 Hz')
  const result=await runChrome('<body data-rate="'+hz+'"></body>',modules,exercise)
  if(hz)console.log('Blank model benchmark',result)
})

// Replace only the model runtime on a disposable origin. Exercise the actual
// worker message boundary, score partition, weak cap and track association.
test('Chrome passes weak boxes to existing tracks without counting them',async()=>{
  const modules=new Map()
  for(const file of ['worker.mjs','inference.mjs','detection.mjs','tracking.mjs']){
    modules.set('/vision/'+file,await readFile(new URL('../web/vision/'+file,import.meta.url)))
  }
  modules.set('/vision/ort.wasm.min.mjs',`
    export const env={wasm:{}}
    export class Tensor {}
    const frames=[
      [[100,.1999],[200,.2],[300,.4999],[400,.5]],
      Array.from({length:34},(_,i)=>[20+i*18,.4-i*.001]),
      [[400,.9]],[[450,.35]],[[500,.9]]
    ]
    export const InferenceSession={create:async()=>({
      inputNames:['pixels'],outputNames:['people'],
      run(){
        const rows=frames.shift(),n=rows.length,data=new Float32Array(84*n)
        rows.forEach(([x,score],i)=>{
          data[i]=x
          data[n+i]=270
          data[2*n+i]=n===34?12:48
          data[3*n+i]=180
          data[4*n+i]=score
        })
        return {people:{data,dims:[1,84,n]}}
      }
    })}
  `)
  const result=await runChrome('<body></body>',modules,async()=>{
    const {LocalDetector}=await import('/vision/inference.mjs')
    const {Tracker}=await import('/vision/tracking.mjs')
    const detector=new LocalDetector()
    const next=()=>detector.detect(new ArrayBuffer(640*640*4))
    const centers=boxes=>boxes.map(b=>b.x+b.w/2)
    try{
      await detector.start()
      const edges=await next(),many=await next()
      const tracker=new Tracker()
      const history=[]
      for(let i=0;i<3;i++){
        const {boxes,weak}=await next()
        const result=tracker.observe({seq:i+1,ms:500*i,width:640,height:640,boxes:[...boxes,...weak]})
        history.push([result.visible.map(v=>v.id),result.points.length,result.alerts.length])
      }
      return [centers(edges.boxes),centers(edges.weak),centers(many.weak),history]
    }finally{detector.close()}
  })
  assert.deepEqual(JSON.parse(result),[
    [400],[300,200],Array.from({length:32},(_,i)=>20+i*18),
    [[[1],1,0],[[],0,0],[[1],1,0]]
  ])
})
