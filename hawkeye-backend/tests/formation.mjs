// Independent extension of the two-person replay. All coordinates are synthetic.
// The reference owner is only used for scoring, never for association.
import assert from 'node:assert/strict'
import {Tracker} from '../web/vision/tracking.mjs'
import {cases as crossing,replay,measure,summary,digest} from './tracking-replay.mjs'

function fixture(name,hz,direction,jitter){
  const trio=name==='trio'
  const count=trio?3:2
  const step=1000/hz
  const offset=name==='small'?24:name==='wide'?132:52
  const distinct=name!=='same'&&name!=='replace'
  const visits=Array.from({length:count},(_,i)=>[i*1000,8500])
  const replacement=name==='replace'||name==='resize'
  const frames=[]
  if(replacement){
    visits[1][1]=3999
    visits.push([4000,8500])
  }
  for(let i=0;i<=8.5*hz;i++){
    const ms=Math.round((i+(jitter&&i>0?[.1,-.1,.15,-.15][i%4]:0))*step)
    if(ms>8500)break
    const moved=ms>=4000
    const rows=[]
    for(let owner=0;owner<count;owner++){
      if(ms<visits[owner][0])continue
      const dx=moved?offset+(jitter?owner*3:0):0
      const cx=320+direction*(owner*80-dx)
      // Same boxes for a common step and a replacement. Only the labels change.
      const who=replacement&&moved?(owner===0?2:0):owner
      const h=(distinct?[160,206,122][owner]:160)+(moved&&jitter?4:0)
      const y=260-h/2+(moved&&jitter?7:0)
      rows.push({owner:who,box:{x:cx-40,y,w:80,h,score:.9}})
    }
    frames.push({ms,rows})
  }
  return {id:[name,hz,direction>0?'left':'right',jitter?'jitter':'fixed'].join('-'),name,hz,jitter,visits,frames}
}

const scenes=['pair','trio','small','wide','same','replace','resize']
const cases=scenes.flatMap(name=>[2,5,10].flatMap(hz=>[-1,1].flatMap(d=>[false,true].map(j=>fixture(name,hz,d,j)))))
const csv=process.argv[2]==='--csv'
if(process.argv.length!==(csv?3:2))throw Error('Usage: node tests/formation.mjs [--csv]')
const log=(...args)=>{if(!csv)console.log(...args)}
const rows=['batch,mode,clip,owner,enter_ms,leave_ms,expected,match,duplicates,outside,miss,alarm_ms,track_ids,mixed_ms,switch_ms']

function record(batch,mode,clip,run,result){
  for(const [i,stat] of result.stats.entries()){
    const owner=i<clip.visits.length?i:null
    const alarms=run.alarms.filter(a=>a.owner===owner)
    if(owner===null&&!alarms.length)continue
    const [enter,leave]=clip.visits[i]??['','']
    rows.push([batch,mode,clip.id,owner??'merged',enter,leave,stat.expected,stat.match,
      stat.duplicates,stat.outside,stat.miss,alarms.map(a=>a.ms).join('|'),alarms.map(a=>a.id).join('|'),
      alarms.filter(a=>a.mixed).map(a=>a.ms).join('|'),stat.changes?.join('|')].join(','))
  }
}

assert.equal(digest(cases),'09b9775e8f47d6dd2d1ad9e03017c59579e813a11e0827d336061b0e9bf74d9f')
log('Group motion',cases.length,'SHA256',digest(cases))
// The observation histories are identical even though one visit ends early.
// A tracker cannot reliably distinguish either pair from the boxes alone.
for(const [a,b] of [['same','replace'],['pair','resize']]){
  const observations=name=>cases.filter(c=>c.name===name).map(c=>
    c.frames.map(({ms,rows})=>[ms,rows.map(r=>r.box)]))
  assert.deepEqual(observations(a),observations(b))
}

for(const sizeRecovery of [false,true]){
  const mode=sizeRecovery?'size':'current'
  const options={sizeRecovery}
  const normal=cases.map(c=>replay(c,'normal',options))
  const expected=sizeRecovery?'a8c7b6a32d85f2ff3bef32f67ae1091e494a1af07cf9465b96d40483e780d3a8'
    :'28edf4e96edb253122c8666aa03c67a106344f201d1fea6f7085879cc4613b2b'
  assert.equal(digest(normal),expected,mode+' trace changed')
  const results=cases.map((c,i)=>{
    for(const order of ['reverse','alternating']){
      assert.deepEqual(replay(c,order,options),normal[i],c.id+' '+mode+' '+order)
    }
    const result=measure(c,normal[i])
    if(csv)record('formation',mode,c,normal[i],result)
    return result
  })
  for(const name of scenes){
    log(mode,name,JSON.stringify(summary(results.filter((_,i)=>cases[i].name===name))))
  }
  const all=summary(results)
  const {match,duplicates,outside,miss,switches,mixed,cleanMatch}=all
  assert.deepEqual([all.expected,match,duplicates,outside,miss,switches,mixed,cleanMatch],
    sizeRecovery?[180,144,36,0,36,60,12,144]:[180,120,48,12,60,108,12,120])
  log(mode,'all',JSON.stringify(all))

  const prior=crossing.map(c=>replay(c,'normal',options))
  assert.equal(digest(prior),'3954b054b26e373c3ddb083d23acf311dc47dad945c3bada4584ad6ba96f6588')
  for(const [i,c] of crossing.entries()){
    for(const order of ['reverse','alternating'])assert.deepEqual(replay(c,order,options),prior[i],c.id)
    if(csv)record('crossing',mode,c,prior[i],measure(c,prior[i]))
  }
  log(mode,'original 90 crossing clips unchanged, three detector orders')
}
// These one-step boundary checks are outside the scored cohorts.
function shift({sizeRecovery=true,gap=500,lost=false,interrupt=false,weak=false,behavior=null,step=52,h=206}={}){
  const tracker=new Tracker({sizeRecovery,behavior})
  const box=(x,h,score=.9)=>({x:x-40,y:260-h/2,w:80,h,score})
  const sample=(ms,boxes)=>tracker.observe({ms,seq:ms+1,width:640,height:640,boxes})
  sample(0,[box(320,160),box(400,206)])
  if(lost)sample(100,[])
  if(interrupt)tracker.interrupt()
  const boxes=[box(400-step,h),box(320-step,160)]
  if(weak)boxes.push(box(120,160,.35))
  return sample(gap,boxes).visible.map(v=>v.id)
}
assert.deepEqual(shift({gap:1100}),[2,1])
for(const options of [{sizeRecovery:false},{gap:1101},{lost:true},{interrupt:true},{weak:true},
  {behavior:{reset(){},scene(){},target(){}}},{step:88},{h:230}]){
  assert.deepEqual(shift(options),[1,3],JSON.stringify(options))
}
log('Recovery boundaries and exclusions PASS')
if(csv)process.stdout.write(rows.join('\n')+'\n')
