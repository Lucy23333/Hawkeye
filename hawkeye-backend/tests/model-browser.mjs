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
