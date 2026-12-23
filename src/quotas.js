import {forecast,sample} from './forecast.js'

// Project the same tracking result into every quota view. Never change a stored snapshot.
export function deriveQuotas(tracked,now,previous=new Map(),demoSamples) {
  const samples=new Map()
  const rows=tracked.filter(r=>r.status==='enabled').map(r=>({
    ...r,groups:r.groups.map(g=>({...g,windows:g.windows.map(w=>{
      const stale=!r.live || Number.isFinite(w.savedAt) || (Number.isFinite(w.reset)&&w.reset<=now)
      const id=JSON.stringify([r.driver,r.id,g.name,w.key])
      const points=stale?[]:demoSamples?demoSamples(w,now):sample(previous.get(id),w.used,r.checked,w.reset)
      if(points.length) samples.set(id,points)
      return {...w,stale,prediction:forecast(points,now)}
    })}))
  }))
  return {rows,samples}
}
