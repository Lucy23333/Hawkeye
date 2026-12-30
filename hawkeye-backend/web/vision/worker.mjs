import {env, InferenceSession, Tensor} from './ort.wasm.min.mjs'
import {people} from './detection.mjs'

const area = 640 * 640
const rgb = new Float32Array(3 * area)
env.wasm.numThreads = 1
env.wasm.wasmPaths = new URL('./', import.meta.url).href

async function start() {
  const model = await InferenceSession.create(new URL('yolov8n.onnx', import.meta.url).href,
    {executionProviders:['wasm']})
  self.onmessage = async ({data}) => {
    try {
      const pixels = new Uint8ClampedArray(data)
      for (let i=0; i<area; i++) {
        rgb[i] = pixels[i*4]/255
        rgb[i+area] = pixels[i*4+1]/255
        rgb[i+2*area] = pixels[i*4+2]/255
      }
      const tensor = new Tensor('float32', rgb, [1,3,640,640])
      const begin = performance.now()
      const output = await model.run({[model.inputNames[0]]:tensor})
      const modelMs = performance.now()-begin
      const candidates=people(output[model.outputNames[0]],.2)
      self.postMessage({modelMs,boxes:candidates.filter(b=>b.score>=.5),
        weak:candidates.filter(b=>b.score<.5).slice(0,32)})
    } catch (error) {
      console.error(error)
      self.postMessage({error:true})
    }
  }
  self.postMessage({ready:true})
}

start().catch(error => {
  console.error(error)
  self.postMessage({error:true})
})
