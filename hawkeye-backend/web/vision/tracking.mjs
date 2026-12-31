// Session-local, single-camera association. These numbers are not identities.
// The only evidence retained is the bounded run of strong in-zone detections.
const unit=n=>Math.round(Math.min(1,Math.max(0,n))*10000)/10000
const center=([l,t,r,b])=>[(l+r)/2,(t+b)/2]
const size=([l,t,r,b])=>[r-l,b-t]
const limit=32
const gap=3000
export const predictionLimitMs=1100

export function originalBox({x,y,w,h,score},dx,dy){
  if(![x,y,w,h,score,dx,dy].every(Number.isFinite)||score<.2||score>1||dx<0||dy<0||dx>=320||dy>=320)return
  const width=640-2*dx,height=640-2*dy
  const box=[unit((x-dx)/width),unit((y-dy)/height),unit((x+w-dx)/width),unit((y+h-dy)/height)]
  if(box[0]>=box[2]||box[1]>=box[3])return
  return {box,score:Math.floor(score*10000)/10000}
}

export function foot([l,,r,b]){
  return {x:unit((l+r)/2),y:b}
}

// Gate by size and predicted displacement. Prefer the closest admissible
// pair, consuming each detection and track at most once in each frame.
function cost(track,box,ms){
  const [w,h]=size(track.box), [u,v]=size(box)
  if(Math.max(w/u,u/w,h/v,v/h)>2.2)return Infinity
  const [x,y]=center(track.box), [a,b]=center(box)
  const dt=Math.min(predictionLimitMs,ms-track.last)
  const dist=Math.hypot((a-x-track.vx*dt)/Math.min(.24,w+.045),
                        (b-y-track.vy*dt)/Math.min(.24,h*.55+.045))
  return dist+.2*(Math.abs(Math.log(w/u))+Math.abs(Math.log(h/v)))
}

// A neighbour may take the only reachable box of another moving target.
// Retry an incomplete assignment only if stable box sizes give a unique
// one-to-one solution inside the original motion gate. Never reorder points.
function repairBySize(tracks,candidates,edges,ms){
  if(tracks.length<2||tracks.length!==candidates.length||tracks.every(t=>t.match))return
  if(tracks.some(t=>t.suspended||t.missing!==undefined||ms-t.last>predictionLimitMs)||
     candidates.some(c=>c.ambiguous))return
  const pairs=new Map(),used=new Set()
  for(const {t,c,distance} of edges){
    const [w,h]=size(t.box),[u,v]=size(c.box)
    const ratio=Math.max(w/u,u/w,h/v,v/h)
    if(ratio>1.1)continue
    if(distance>.75||pairs.has(t)||used.has(c))return
    pairs.set(t,c)
    used.add(c)
  }
  if(pairs.size!==tracks.length)return
  for(const [t,c] of pairs){
    t.match=c
    c.track=t
  }
}

function associate(tracks,candidates,ms,repair=false){
  const edges=[]
  for(const c of candidates){
    const start=edges.length
    for(const t of tracks){
      const distance=cost(t,c.box,ms)
      if(distance<=1)edges.push({t,c,distance})
    }
    c.options=edges.length-start
  }
  // At equal cost, take the box with fewer possible tracks first. Otherwise
  // a shared box can be rejected before an exclusive match disambiguates it.
  // Sort edges only: the detector order defines the uploaded point indices.
  edges.sort((a,b)=>a.distance-b.distance||a.c.options-b.c.options||
    b.c.score-a.c.score||a.c.box[0]-b.c.box[0]||a.c.box[1]-b.c.box[1]||
    a.c.box[2]-b.c.box[2]||a.c.box[3]-b.c.box[3])
  for(const {t,c,distance} of edges){
    if(t.match||c.track||c.ambiguous)continue
    // Two nearly identical predictions and a single merged detection do
    // not establish who is visible. Keep both predictions for reacquisition.
    if(edges.some(e=>e.c===c&&e.t!==t&&!e.t.match&&Math.abs(e.distance-distance)<.02)){
      c.ambiguous=true
      continue
    }
    t.match=c
    c.track=t
  }
  if(repair)repairBySize(tracks,candidates,edges,ms)
}

// At low rates a turn can put a lone target back at its penultimate
// position, far from its velocity prediction. Require both a short step
// from the last box and a close return to an observed high-score box.
function matchReturn(t,c,ms){
  const previous=t.samples.at(-2)
  if(t.match||!previous||ms-t.last>1500)return
  const stationary={...t,vx:0,vy:0}
  if(cost(stationary,c.box,ms)>1||cost({...stationary,box:previous.box},c.box,ms)>.25)return
  t.match=c
  c.track=t
}

export class Tracker {
  tracks=[]
  next=1
  constructor({strict=false,dwellMs=0,zone=null,behavior=null,sizeRecovery=false}={}){
    this.required=strict?3:2
    this.dwell=dwellMs
    this.zone=zone
    this.behavior=behavior
    // Offline comparison only. A replacement can mimic a change of scale.
    this.sizeRecovery=sizeRecovery&&!behavior
  }
  // No frames is not an empty scene. Break unfinished dwell, suspend motion
  // prediction and preserve the alert latch until fresh misses confirm loss.
  interrupt(){
    this.behavior?.interrupt()
    for(const t of this.tracks){
      t.samples=[]
      t.missing=undefined
      t.vx=t.vy=0
      t.suspended=true
    }
    this.previous=undefined
  }
  retryAfterMiss(id,retryAt){
    const t=this.tracks.find(t=>t.id===id)
    if(!t?.alerted||this.behavior)return
    t.alerted=false
    t.samples=[]
    t.retryAt=retryAt
    return true
  }
  observe({seq,ms,width,height,boxes,dx=0,dy=0}){
    if(![seq,ms,width,height].every(Number.isSafeInteger)||ms<0||seq<1||width<1||height<1||
       seq<=this.seq||ms<=this.ms)throw Error('无效或重复的观测帧')
    if(this.width!==width||this.height!==height){
      this.tracks=[]
      this.behavior?.reset()
    }
    if(ms-this.previous>gap)this.interrupt()
    this.seq=seq
    this.previous=this.ms=ms
    this.width=width
    this.height=height
    const strong=[],weak=[],points=[]
    let overflow=false
    for(const raw of boxes){
      const c=originalBox(raw,dx,dy)
      if(!c)continue
      const {x,y}=foot(c.box),z=this.zone
      if(z&&(x<z.left||x>z.right||y<z.top||y>z.bottom))continue
      if(c.score>=.5){
        // Keep scene counts independent of association and slot availability.
        if(points.length<64)points.push({x,y})
        if(strong.length<limit)strong.push(c)
        else overflow=true
      }else if(weak.length<limit)weak.push(c)
    }
    for(const t of this.tracks)t.match=null
    associate(this.tracks,strong,ms,this.sizeRecovery&&!overflow&&!weak.length)
    if(this.behavior&&this.tracks.length===1&&strong.length===1&&!weak.length){
      matchReturn(this.tracks[0],strong[0],ms)
    }
    associate(this.tracks.filter(t=>!t.match),weak,ms)
    const lost=[],departed=[]
    this.tracks=this.tracks.filter(t=>{
      const c=t.match
      if(c){
        const [x,y]=center(t.box),[a,b]=center(c.box)
        const dt=ms-t.last
        if(!t.suspended){
          t.vx=(a-x)/dt
          t.vy=(b-y)/dt
        }
        t.suspended=false
        t.box=c.box
        t.last=ms
      }
      if(c?.score>=.5){
        t.missing=undefined
        return true
      }
      t.samples=[]
      t.missing??=ms
      if(ms-t.missing>=1500){
        departed.push(t.id)
        return false
      }
      lost.push(t.id)
      return true
    })
    const visible=[],alerts=[],events=[]
    const groups=this.behavior?.scene(ms,points,this.required,events)||[]
    for(const [index,c] of strong.entries()){
      if(c.ambiguous)continue
      let t=c.track
      if(!t){
        if(this.tracks.length>=limit){overflow=true;continue}
        t={id:this.next++,box:c.box,last:ms,vx:0,vy:0,samples:[],alerted:false}
        this.tracks.push(t)
      }
      if(this.behavior){
        this.behavior.target(t,{seq,ms,box:c.box,score:c.score},this.required,
          {point_index:index,width,height},events)
      }else if(!t.alerted){
        t.samples.push({seq,ms,box:c.box,score:c.score})
        // At 10 Hz the 10 s dwell fits. Keep the start if sampling faster.
        if(t.samples.length>110)t.samples.splice(1,1)
        t.elapsed=ms-t.samples[0].ms
        if(t.samples.length>=this.required&&t.elapsed>=this.dwell&&ms>=(t.retryAt??0)){
          alerts.push({track_id:t.id,point_index:index,width,height,
            required:this.required,dwell_ms:this.dwell,samples:t.samples})
          t.alerted=true
          t.samples=[]
        }
      }
      visible.push({id:t.id,box:c.box,elapsed:t.elapsed,alerted:t.alerted})
    }
    return {visible,alerts,lost,departed,points,overflow,events,groups}
  }
}
