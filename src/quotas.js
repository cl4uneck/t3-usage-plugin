import {forecast,sample} from './forecast.js'
import {hasMissingExpectedWeekly,windowFreshness} from './model.js'

// Project the same tracking result into every quota view. Never change a stored snapshot.
export function deriveQuotas(tracked,now,previous=new Map(),demoSamples) {
  const samples=new Map()
  const rows=tracked.filter(r=>r.status==='enabled').map(r=>({
    ...r,asOf:now,groups:r.groups.map(g=>{
      const windows=g.windows.map(w=>{
        const {stale,reason,ageMs}=windowFreshness({...w,live:!!r.live},r.checked,now)
        const id=JSON.stringify([r.environmentId||'',r.driver,r.id,r.loginGen||1,g.name,w.key])
        const points=stale?[]:demoSamples?demoSamples(w,now):sample(previous.get(id),w.used,w.checked??r.checked,w.reset)
        if(points.length) samples.set(id,points)
        return {...w,stale,ageMs,freshnessReason:reason,prediction:forecast(points,now)}
      })
      return {...g,incompleteWeekly:hasMissingExpectedWeekly(r,g),windows}
    })
  }))
  return {rows,samples}
}
