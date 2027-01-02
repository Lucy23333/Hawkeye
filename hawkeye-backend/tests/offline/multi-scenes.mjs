import {visit} from './annotations.mjs'

// Labels describe uninterrupted occupancy even when no box is visible.
// Each local owner has exactly one visit. No identity is shared across clips.
const pair=[[500,9500],[1500,9500]]
const visits={
  lanes:pair,pass:pair,turn:pair,occluded:pair,shift:pair,
  replace:[[500,9500],[1500,4200],[4200,9500]],
  trio:[...pair,[2450,9500]],
  relay:[[500,2800],[2800,5100]]
}

function observations(scene,ms,direction){
  const boxes=[]
  function add(x,h=160,y=280){
    boxes.push({x:320+direction*x-40,y:y-h/2,w:80,h,score:.9})
  }
  if(ms<500||ms>=9500)return boxes
  if(scene==='relay'){
    if(ms<5100)add(ms<2800?-16:8)
  }else if(scene==='lanes'){
    const dx=Math.max(-180,Math.min(180,(ms-3600)*.08))
    add(dx,160,180)
    if(ms>=1500)add(-dx,160,390)
  }else if(scene==='pass'||scene==='turn'){
    // Both hidden together. Either side may be occupied by either person.
    if(ms<3100||ms>=3900){
      add(-48)
      if(ms>=1500)add(48)
    }
  }else if(scene==='occluded'){
    if(ms<4000||ms>=6100)add(-100)
    if(ms>=1500)add(100)
  }else{
    const step=ms<4200?0:58
    add(-60-step)
    if(ms>=1500)add(24-step,208)
    if(scene==='trio'&&ms>=2450)add(108-step,120)
  }
  return boxes
}

// Reference owner of each box, in the original detector order. Never pass
// this mapping or the visits to the tracker.
function owners(scene,ms){
  if(ms<500||ms>=9500)return []
  if(scene==='relay')return ms>=5100?[]:[ms<2800?0:1]
  if(ms<1500)return [0]
  if((scene==='pass'||scene==='turn')&&ms>=3100&&ms<3900)return []
  if(scene==='pass'&&ms>=3900)return [1,0]
  if(scene==='occluded'&&ms>=4000&&ms<6100)return [1]
  if(scene==='replace'&&ms>=4200)return [2,0]
  if(scene==='trio'&&ms>=2450)return [0,1,2]
  return [0,1]
}

export const tickMs=50
export function fixtures(){
  const clips=[]
  for(const [scene,intervals] of Object.entries(visits)){
    for(const direction of [1,-1]){
      const source=Array.from({length:10000/tickMs},(_,frame)=>{
        const ms=frame*tickMs
        return {frame,ms,boxes:observations(scene,ms,direction),weak:[]}
      })
      for(const hz of [2,5,10]){
        const period=1000/hz
        for(const phaseMs of [0,period/2]){
          const samples=source.filter(s=>s.ms%period===phaseMs)
          const labels={
            region:[visit(500,scene==='relay'?5100:9500)],
            people:intervals.map(([a,b])=>visit(a,b)),
            owners:samples.map(s=>owners(scene,s.ms))
          }
          const id=[scene,direction===1?'original':'mirror',hz,phaseMs].join('-')
          clips.push({id,scene,hz,phaseMs,samples,labels})
        }
      }
    }
  }
  return clips
}
