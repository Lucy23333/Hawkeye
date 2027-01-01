// Executed in an isolated Chromium context. No manifest, labels or paths.
import {LocalDetector} from './inference.mjs'

export async function start({width,height,scaledWidth,scaledHeight,dx,dy}){
  const raw=new OffscreenCanvas(width,height).getContext('2d')
  const source=new OffscreenCanvas(scaledWidth,scaledHeight).getContext('2d')
  const input=new OffscreenCanvas(640,640).getContext('2d',{willReadFrequently:true})
  let detector
  async function open(){
    detector=new LocalDetector()
    await detector.start()
  }
  await open()
  return async()=>{
    const response=await fetch('/pixels',{cache:'no-store'})
    const data=new Uint8ClampedArray(await response.arrayBuffer())
    if(!response.ok||data.length!==width*height*4)throw Error('frame')
    for(let i=0;i<data.length;i+=4){
      const blue=data[i]
      data[i]=data[i+2]
      data[i+2]=blue
      data[i+3]=255
    }
    raw.putImageData(new ImageData(data,width,height),0,0)
    source.drawImage(raw.canvas,0,0,scaledWidth,scaledHeight)
    input.fillStyle='#727272'
    input.fillRect(0,0,640,640)
    input.drawImage(source.canvas,dx,dy,640-2*dx,640-2*dy)
    const pixels=input.getImageData(0,0,640,640).data.buffer
    if(!detector)await open()
    try{
      const {boxes,weak}=await detector.detect(pixels)
      return {boxes,weak}
    }catch{
      detector.close()
      detector=null
      return {missing:'inference'}
    }
  }
}
