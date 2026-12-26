const paths={
 desk:'M3 3h7v8H3zM14 3h7v5h-7zM3 15h7v6H3zM14 12h7v9h-7z',
 home:'M4 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM16 10l6-4v12l-6-4',
 dash:'M4 18h16l-2-3V10a6 6 0 1 0-12 0v5ZM10 21h4M12 2v2',
 me:'M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0',
 night:'M20.5 14a9 9 0 0 1-11-11 9 9 0 1 0 11 11Z',
 day:'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5'
}
function glyph(key){
 return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+paths[key]+'"/></svg>'
}
export function shell(dev,onSwitch){
 const bar=document.createElement('header')
 bar.className='sitebar'
 bar.innerHTML=`<div class="wrap">
 <div class="brand"><svg viewBox="0 0 36 36" aria-hidden="true" class="crest"><path fill="currentColor" d="M1 5 18 12 35 5 29 20 18 31 7 20Z"/><path fill="white" d="m6 11 11 5-5 3zm24 0-11 5 5 3z"/><path fill="#8ce9dc" d="m18 19 3 2-3 6-3-6Z"/></svg>HAWKEYE</div>
 <nav class="dock" aria-label="主要导航"></nav>
 <div class="account"><span class="mode"></span><span id="live" role="status">连接中</span><button type="button" id="theme"></button></div></div>`
 const nav=bar.querySelector('nav')
 const account=bar.querySelector('.account')
 bar.querySelector('.mode').textContent=dev?'本机开发':'试运行'
 if(dev){
  bar.querySelector('.mode').classList.add('dev')
  if(!onSwitch)account.insertAdjacentHTML('beforeend','<button id="login">进入开发环境</button>')
 }
 const theme=bar.querySelector('#theme')
 function apply(dark){
  document.documentElement.dataset.theme=dark?'night':'day'
  theme.innerHTML=glyph(dark?'day':'night')
  theme.title=dark?'切换到日间模式':'切换到夜间模式'
  theme.setAttribute('aria-label',theme.title)
 }
 apply(document.documentElement.dataset.theme==='night')
 theme.onclick=()=>{
  apply(document.documentElement.dataset.theme!=='night')
  try{localStorage.setItem('hk-theme',document.documentElement.dataset.theme)}catch{}
 }
 for(const [key,label,url] of [
   ['desk','总览','/app'],['home','设备','/manage'],['dash','事件','/manage?tab=dash'],['me','我的','/manage?tab=me']
 ]){
  if(key==='me'&&dev)continue
  const link=document.createElement('a')
  link.href=url
  link.className='nav-item'
  link.id='nav-'+key
  link.innerHTML=glyph(key)+'<span>'+label+'</span>'
  if(!onSwitch&&key==='desk')link.setAttribute('aria-current','page')
  if(onSwitch&&key!=='desk')link.onclick=e=>{
   if(e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return
   e.preventDefault()
   if(link.getAttribute('aria-current')==='page')return
   history.pushState(null,'',url)
   onSwitch(key)
  }
  if(!onSwitch&&dev)link.onclick=e=>{
   if(!bar.querySelector('#login').hidden){e.preventDefault();bar.querySelector('#login').focus()}
  }
  nav.append(link)
 }
 document.body.prepend(bar)
 if(onSwitch){
  const show=()=>{
   const tab=new URLSearchParams(location.search).get('tab')
   onSwitch(tab==='dash'||(tab==='me'&&!dev)?tab:'home')
  }
  window.addEventListener('popstate',show)
  show()
 }
}

export async function signOut(){
 const csrf=document.cookie.split('; ').find(c=>c.startsWith('csrf='))?.slice(5)
 try{
  const response=await fetch('/logout',{method:'POST',headers:{'X-CSRF-Token':csrf||''}})
  if(response.status===204||response.status===401||response.redirected){location.replace('/login');return}
 }catch{}
 alert('未确认退出，请检查网络后重试。')
}
