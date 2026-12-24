function applyTheme(){
 try{document.documentElement.dataset.theme=localStorage.getItem('hk-theme')||'day'}catch{}
}
applyTheme()
window.addEventListener('storage',applyTheme)
