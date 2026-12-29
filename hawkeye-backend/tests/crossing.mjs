import assert from 'node:assert/strict'
import {cases,scenes,replay,measure,summary,digest} from './tracking-replay.mjs'

console.log('Two-person fixtures',cases.length,'SHA256',digest(cases))
for(const pause of [false,true]){
  const mode=pause?'pause':'current'
  const review={flagged:0,switchAtGap:0}
  const normal=cases.map(c=>replay(c,'normal',{pause,review}))
  const results=cases.map((c,i)=>measure(c,normal[i]))
  // Check every time and normalized assignment, including known errors.
  const expected=pause?'f39a0c02e3e89f146c3324ede6f75e889cef01c54c6905544a71c438464737de'
    :'3954b054b26e373c3ddb083d23acf311dc47dad945c3bada4584ad6ba96f6588'
  assert.equal(digest(normal),expected,mode+' trace changed')
  for(const order of ['reverse','alternating']){
    for(const [i,c] of cases.entries()){
      assert.deepEqual(replay(c,order,{pause}),normal[i],c.id+' '+mode+' '+order)
    }
    console.log(mode,order,'matches normal order in all',cases.length,'clips')
  }
  for(const jitter of [false,true]){
    console.log(mode,jitter?'jitter':'fixed',JSON.stringify(summary(results.filter((_,i)=>cases[i].jitter===jitter))))
  }
  const all=summary(results)
  const {expected:visits,match,duplicates,outside,miss,switches,mixed,cleanMatch}=all
  assert.deepEqual([visits,match,duplicates,outside,miss,switches,mixed,cleanMatch],
    pause?[180,160,6,0,20,53,0,160]:[180,166,6,6,14,53,12,160])
  assert.equal(all.total,normal.reduce((n,r)=>n+r.alarms.length,0))
  console.log(mode,'all',JSON.stringify(all))
  assert.deepEqual(review,pause?{flagged:0,switchAtGap:0}:{flagged:36,switchAtGap:12})
  console.log(mode,'sampling gaps',JSON.stringify(review))
  for(const [name] of scenes){
    const s=summary(results.filter((_,i)=>cases[i].name===name))
    if(s.miss||s.duplicates||s.outside||s.switches||s.mixed){
      console.log(mode,name,JSON.stringify(s))
    }
  }
}
