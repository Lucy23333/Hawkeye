import {Behavior} from './behavior.mjs'

// Fixed post-tracking samples. No detector, camera, wall clock or upload.
const clamp=n=>Math.min(.98,Math.max(.02,n))
function pointsAt(sample,i,[x,y],people){
  const u=.06+.88*i/40
  switch(sample){
    case 'arrive': x=.06+(x-.06)*Math.min(i/12,1);break
    case 'east': x=u;break
    case 'west': x=1-u;break
    case 'south': y=u;break
    case 'north': y=1-u;break
    case 'loiter': x+=.14*Math.sin(i*Math.PI/4);break
    case 'group':
      return Array.from({length:people},(_,j)=>({
        x:Math.min(.84,Math.max(.16,x))+(j%4-(Math.min(people,4)-1)/2)*.08,
        y:Math.min(.9,Math.max(.1,y))+Math.floor(j/4)*.08
      }))
  }
  return [{x:clamp(x),y:clamp(y)}]
}

export function preview(rules,sample,anchor,people){
  const engine=new Behavior({version:'simulation',rules})
  const targets=[],frames=[],hits=[]
  for(let i=0;i<=40;i++){
    const ms=i*250,points=pointsAt(sample,i,anchor,people),events=[]
    frames.push(points)
    points.forEach(({x,y},index)=>{
      const t=targets[index]??={id:index+1,samples:[]}
      engine.target(t,{ms,seq:i+1,box:[x-.015,Math.max(0,y-.08),x+.015,y],score:.95},2,{},events)
    })
    engine.scene(ms,points,2,events)
    for(const {behavior,track} of events){
      for(const id of behavior.ids)hits.push({frame:i,id,target:track?.track_id})
    }
  }
  return {frames,hits}
}
