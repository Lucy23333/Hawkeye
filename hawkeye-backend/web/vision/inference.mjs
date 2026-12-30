// One transferable frame in flight, no backlog. A timed-out worker is retired
// so a late result cannot satisfy another request or a subsequent camera run.
export class LocalDetector {
  constructor(worker=new Worker('/vision/worker.mjs',{type:'module'})){
    this.worker=worker
  }
  async start(timeout=60000){
    const result=await this.request(null,timeout)
    if(!result.ready)throw Error('识别模块加载失败')
    this.ready=true
  }
  async detect(pixels,timeout=15000){
    if(!this.ready)throw Error('识别模块未就绪')
    const {boxes,weak=[],modelMs=null}=await this.request(pixels,timeout)
    if(!Array.isArray(boxes)||!Array.isArray(weak))throw Error('无效识别结果')
    return {boxes,weak,modelMs}
  }
  request(pixels,timeout){
    if(this.pending||this.closed)throw Error('推理服务忙或已停止')
    return new Promise((resolve,reject)=>{
      const finish=(error,result)=>{
        if(this.pending!==finish)return
        clearTimeout(timer)
        this.pending=null
        if(error){this.close();reject(error)}
        else resolve(result)
      }
      this.pending=finish
      const timer=setTimeout(()=>finish(Error('推理超时')),timeout)
      this.worker.onmessage=({data})=>data&&!data.error?finish(null,data):finish(Error('推理失败'))
      this.worker.onerror=()=>finish(Error('识别模块加载失败'))
      if(pixels){
        try{this.worker.postMessage(pixels,[pixels])}
        catch(e){finish(e)}
      }
    })
  }
  close(){
    if(this.closed)return
    this.closed=true
    this.ready=false
    this.worker.terminate()
    this.pending?.(Error('识别已停止'))
  }
}
