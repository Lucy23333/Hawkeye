const form = document.querySelector('form')
const status = document.getElementById('status')
async function check(){
  try{
    const r=await fetch('/identity')
    if(r.status===401){
      status.textContent='请在电脑管理端打开「手机配对」，输入生成的 12 位配对码。'
      form.hidden=false
    } else if(r.ok) {
      status.textContent='已配对 · '+(await r.json()).id
      document.getElementById('camera').hidden=false
    } else throw Error()
  }catch{status.textContent='暂时无法连接，请刷新重试。'}
}
form.onsubmit=async e=>{
  e.preventDefault()
  const button=form.querySelector('button')
  button.disabled=true
  try{
    const r=await fetch('/pair',{method:'POST',headers:{'Content-Type':'application/json','X-Hawkeye-Mobile':'1'},body:JSON.stringify({code:document.getElementById('code').value})})
    if(r.ok){form.reset();location.replace('/camera');return}
    form.querySelector('output').textContent=r.status===429?'尝试过多，请等待一分钟':'配对失败，请确认配对码有效且尚未使用。'
  } catch {form.querySelector('output').textContent='连接中断，请刷新检查配对状态。'}
  finally{button.disabled=false}
}
check()
