import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {runChrome} from './chrome.mjs'

// A local runtime smoke test, independent of the mock detector in health-browser.
// Two synthetic empty frames exercise session creation and reuse, not accuracy.
async function exercise(){
  const worker=new Worker('/vision/worker.mjs',{type:'module'})
  const receive=()=>new Promise((resolve,reject)=>{
    worker.onmessage=({data})=>data.error?reject(Error('model failed')):resolve(data)
    worker.onerror=e=>reject(Error(e.message))
  })
  try{
    if(!(await receive()).ready)throw Error('worker not ready')
    for(const shade of [0,114]){
      const pixels=new Uint8ClampedArray(640*640*4).fill(shade)
      for(let i=3;i<pixels.length;i+=4)pixels[i]=255
      const result=receive()
      worker.postMessage(pixels.buffer,[pixels.buffer])
      const {boxes}=await result
      if(!Array.isArray(boxes)||boxes.length)throw Error('unexpected empty scene result')
    }
  }finally{worker.terminate()}
}

test('Chrome runs the bundled ONNX worker twice on blank frames',async()=>{
  const modules=new Map()
  for(const file of ['worker.mjs','detection.mjs','ort.wasm.min.mjs','ort-wasm-simd-threaded.mjs',
    'ort-wasm-simd-threaded.wasm','yolov8n.onnx']){
    modules.set('/vision/'+file,await readFile(new URL('../web/vision/'+file,import.meta.url)))
  }
  await runChrome('<body></body>',modules,exercise)
})
