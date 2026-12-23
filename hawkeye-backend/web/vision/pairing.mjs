const el = id => document.getElementById(id)
const states = {pending:'等待配对',expired:'已过期',revoked:'已撤销',active:'正在识别',manual:'手动采集',stalled:'画面中断',paused:'后台暂停',idle:'未开启',offline:'离线',degraded:'识别不可用'}
let shown, version=0
async function api(action,id) {
  const csrf = document.cookie.split('; ').find(x=>x.startsWith('csrf='))?.slice(5)
  const r = await fetch(action?'/pairing':'/pairing?list=1',action?{
    method:'POST',headers:{'X-CSRF-Token':csrf,'Content-Type':'application/json'},body:JSON.stringify({action,id})
  }:{})
  if (!r.ok || r.redirected) throw Error('操作失败，请检查连接和登录状态')
  if (r.status!==204) return r.json()
}
async function refresh() {
  const current = ++version
  try {
    const rows = await api()
    if (current!==version) return
    el('error').textContent = rows.length?'':'还没有设备，生成配对码开始。'
    el('list').replaceChildren()
    if (!rows.some(d=>d.id===shown && d.state==='pending')) el('result').textContent=''
    for(const d of rows) {
      const row=document.createElement('article'), info=document.createElement('div')
      const title=document.createElement('b'), time=document.createElement('small')
      title.textContent = d.id+' · '+states[d.state]
      time.textContent = d.last?'最近心跳 '+new Date(1000*d.last).toLocaleString():'暂无心跳'
      info.append(title,document.createElement('br'),time)
      row.append(info)
      if(!['expired','revoked'].includes(d.state)) {
        const btn=document.createElement('button')
        btn.textContent='撤销'
        btn.onclick=async()=>{
          if(!confirm('撤销 '+d.id+' 的采集权限？'))return
          try { await api('revoke',d.id); await refresh() }
          catch(e){el('error').textContent=e.message}
        }
        row.append(btn)
      }
      el('list').append(row)
    }
  }catch(e){el('error').textContent='状态未更新 · '+e.message}
}
el('issue').onclick=async()=>{
  el('issue').disabled=true
  try {
    const d=await api('issue')
    shown=d.id
    el('result').textContent=d.code+'  ·  '+d.id
    setTimeout(()=>{if(shown===d.id)el('result').textContent=''},300000)
    await refresh()
  }catch(e){el('error').textContent=e.message}
  finally{el('issue').disabled=false}
}
refresh()
setInterval(refresh,10000)
