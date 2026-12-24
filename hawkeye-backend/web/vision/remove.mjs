// Both views require the same explicit, evidence-specific confirmation.
export async function removeCapture(event, environment) {
  const {ID, Filename, DeviceID, CaptureTime} = event
  if (!confirm([environment+' · 删除抓拍 #'+ID, DeviceID+' · '+CaptureTime,
    '将永久删除这张原图、事件、关联任务和时间线。设备及其他记录会保留。','确认删除？'].join('\n'))) return false
  const csrf=document.cookie.split('; ').find(c=>c.startsWith('csrf='))?.slice(5)
  const query=new URLSearchParams({id:ID,filename:Filename})
  const res=await fetch('/delete?'+query,{method:'POST',redirect:'error',headers:{'X-CSRF-Token':csrf||''}})
  if (!res.ok) throw Error(({401:'请重新登录',403:'登录或授权已失效',404:'记录已变化，请刷新',409:'原图缺失、共享或待恢复，请检查存储'})[res.status]||'未确认删除，请刷新并检查服务日志')
  if((await res.json()).deleted!==ID)throw Error('未确认删除，请刷新核对')
  return true
}
