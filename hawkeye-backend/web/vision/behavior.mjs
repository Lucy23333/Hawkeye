// Local capture triggers only. Keep geometry and timing in sync with
// internal/rules/behavior.go, which verifies the evidence on delivery.
const margin=.015
const inside=([l,t,r,b],x,y,pad=margin)=>x>=l+pad&&x<=r-pad&&y>=t+pad&&y<=b-pad
const position=({box:[l,,r,b],ms})=>({x:(l+r)/2,y:b,ms})
const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y)

function crosses({line:[x,y,x2,y2],direction},path){
  const dx=x2-x,dy=y2-y
  const side=p=>(dx*(p.y-y)-dy*(p.x-x))/Math.hypot(dx,dy)
  const end=path.at(-1),b=side(end)
  if(Math.abs(b)<margin||direction!=='both'&&direction!==(b>0?'positive':'negative'))return false
  let i=path.length-2
  while(i>=0&&Math.abs(side(path[i]))<margin)i--
  if(i<0||end.ms-path[i].ms>2000||side(path[i])*b>=0)return false
  let count=0
  for(let j=i+1;j<path.length;j++){
    const a=path[j-1],p=path[j],u=side(a),v=side(p)
    if(Math.abs(v)<1e-9){
      const next=path[j+1]
      if(!next||u*side(next)>=0||Math.abs(side(next))<1e-9)return false
    }else if(Math.abs(u)<1e-9||u*v>=0)continue
    const t=u/(u-v)
    const along=((a.x+t*(p.x-a.x)-x)*dx+(a.y+t*(p.y-a.y)-y)*dy)/(dx*dx+dy*dy)
    if(along<=1e-9||along>=1-1e-9)return false
    count++
  }
  return count===1
}

function turns(path,axis){
  let anchor=path[0][axis],direction=0,n=0
  for(const p of path.slice(1)){
    const v=p[axis]
    if(direction*(v-anchor)>0){anchor=v;continue}
    if(Math.abs(v-anchor)<.12)continue
    if(direction)n++
    direction=Math.sign(v-anchor)
    anchor=v
  }
  return n
}

function loiters(path,hold){
  const end=path.at(-1)
  let i=0
  while(i+1<path.length&&end.ms-path[i+1].ms>=hold)i++
  path=path.slice(i)
  if(distance(end,path[0])>.12)return false
  const length=path.slice(1).reduce((d,p,j)=>d+distance(p,path[j]),0)
  return length>=.48&&Math.max(turns(path,'x'),turns(path,'y'))>=2
}

// A break in observation cancels partial timers, never an active latch.
function clearPending(state){
  state.frames=[]
  state.below=undefined
}
function recover(state,below,ms,delay){
  if(!below){state.below=undefined;return}
  state.below??=ms
  if(ms-state.below>=delay)state.active=false
}

export class Behavior {
  constructor({version,rules}){
    this.version=version
    this.targets=rules.filter(r=>r.behavior!=='crowd')
    this.groups=rules.filter(r=>r.behavior==='crowd').map(rule=>({rule,frames:[]}))
  }
  interrupt(){
    for(const group of this.groups)clearPending(group)
  }
  reset(){
    this.interrupt()
    for(const group of this.groups)group.active=false
  }
  scene(ms,points,required,events){
    const status=[]
    for(const g of this.groups){
      const {id,zone,min_people,hold_ms}=g.rule
      if(ms-g.last>1500)clearPending(g)
      g.last=ms
      const feet=[]
      for(const {x,y} of points){
        if(inside(zone,x,y)&&!feet.some(([a,b])=>x===a&&y===b))feet.push([x,y])
      }
      recover(g,feet.length<min_people,ms,2000)
      if(feet.length<min_people||g.active)g.frames=[]
      else{
        g.frames.push({ms,feet:feet.slice(0,min_people)})
        if(g.frames.length>55)g.frames.shift()
        if(g.frames.length>=required&&ms-g.frames[0].ms>=hold_ms){
          events.push({behavior:{version:this.version,ids:[id],crowd:g.frames}})
          g.active=true
          g.frames=[]
        }
      }
      status.push(id+' 可见 '+feet.length+'/'+min_people+' 人'+(g.active?' · 聚集提醒中':''))
    }
    return status
  }
  target(t,sample,required,meta,events){
    const {ms}=sample
    if(ms-t.samples.at(-1)?.ms>1500)t.samples=[]
    if(!t.samples.length){
      t.states??=new Map()
      for(const s of t.states.values())s.below=undefined
    }
    t.samples.push(sample)
    // Even at 1 Hz do not retain a hundred seconds of prior movement.
    while(t.samples.length>100||ms-t.samples[0].ms>10000)t.samples.shift()
    const path=t.samples.map(position),end=path.at(-1),ids=[]
    t.elapsed=ms-path[0].ms
    for(const rule of this.targets){
      const {id,behavior,zone,hold_ms=0}=rule
      if(behavior==='cross'){
        if(path.length>=required&&crosses(rule,path))ids.push(id)
        continue
      }
      if(!t.states.has(id))t.states.set(id,{})
      const state=t.states.get(id)
      recover(state,!inside(zone,end.x,end.y,-margin),ms,1000)
      if(state.active)continue
      let start=path.length
      while(start&&inside(zone,path[start-1].x,path[start-1].y))start--
      if(path.length-start<required||ms-path[start].ms<hold_ms)continue
      if(behavior==='loiter'&&!loiters(path.slice(start),hold_ms))continue
      ids.push(id)
      state.active=true
    }
    if(ids.length){
      events.push({behavior:{version:this.version,ids},
        track:{...meta,track_id:t.id,required,dwell_ms:0,samples:t.samples.slice()}})
    }
    t.alerted=ids.length>0
  }
}
