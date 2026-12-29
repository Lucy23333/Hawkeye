// Inclusive, non-overlapping windows. Pass tickMs=1 for timestamps in milliseconds.
export function score(windows,alarms,tickMs){
  const seen=new Set(),wait=[]
  let duplicates=0,outside=0
  for(const t of alarms){
    const index=windows.findIndex(([lo,hi])=>lo<=t&&t<=hi)
    if(index<0)outside++
    else if(seen.has(index))duplicates++
    else{
      seen.add(index)
      wait.push((t-windows[index][0])*tickMs)
    }
  }
  return {expected:windows.length,match:seen.size,duplicates,outside,miss:windows.length-seen.size,wait}
}
export const ratio=(n,d)=>d?Number((n/d).toFixed(4)):null
export const quantile=(a,p)=>a.length?[...a].sort((x,y)=>x-y)[Math.ceil(a.length*p)-1]:null

export function summarize(stats){
  const sum=k=>stats.reduce((n,s)=>n+s[k],0)
  const wait=stats.flatMap(s=>s.wait)
  const expected=sum('expected'),match=sum('match'),duplicates=sum('duplicates'),outside=sum('outside')
  const total=match+duplicates+outside
  return {expected,total,match,duplicates,outside,miss:sum('miss'),
    precision:ratio(match,total),recall:ratio(match,expected),waitMs:[quantile(wait,.5),quantile(wait,.95)]}
}
