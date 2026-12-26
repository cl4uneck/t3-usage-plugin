import {canonicalDriver,hasMissingExpectedWeekly,minute} from './model.js'

// Retain only the current reset cycle and at most two hours, in RAM.
export function sample(previous, used, now, reset) {
  if (!Number.isFinite(used) || !Number.isFinite(now) || !Number.isFinite(reset) || reset<=now) return []
  const last = previous?.at(-1)
  if (!last || last.reset!==reset || last.used>used || last.at>now) return [{at:now,used,reset}]
  if (now===last.at || (now-last.at < minute && used===last.used)) return previous
  return [...previous.filter(p=>now-p.at<=120*minute),{at:now,used,reset}].slice(-121)
}

function quantile(sorted,fraction) {
  const index=(sorted.length-1)*fraction, lower=Math.floor(index)
  return sorted[lower]+(sorted[Math.ceil(index)]-sorted[lower])*(index-lower)
}

function unavailable(uncertaintyReason) {
  return {eta:null,risk:false,etaLow:null,etaHigh:null,reliable:false,
    confidence:uncertaintyReason==='wide-spread'?'low':'none',uncertaintyReason,idle:uncertaintyReason==='idle'}
}

// Preserve the enumerable shape of existing predictions for snapshots and serialization.
// Pass {details:true} to include the additional fields in a copy or JSON export.
function prediction(base,fields,details) {
  if(details) return {...base,...fields}
  for(const [key,value] of Object.entries(fields))
    Object.defineProperty(base,key,{value,enumerable:false})
  return base
}

const incomplete=p=>p.incomplete || p.incompleteWeekly || p.complete===false || p.verified===false || p.stale

export function forecast(points, now, options={}) {
  const last=points?.at(-1)
  if(!last || !Number.isFinite(now) || !Number.isFinite(last.at) || last.at>now ||
    now-last.at>30*minute || (Number.isFinite(last.reset) && now>=last.reset)) return null
  if(incomplete(options) || incomplete(last)) return unavailable('incomplete')
  if(Number.isFinite(last.used) && last.used>=100)
    return {eta:0,etaLow:0,etaHigh:0,risk:true,depleted:true,reliable:true,confidence:'high',uncertaintyReason:null}
  if(!Number.isFinite(last.reset)) return unavailable('incomplete')

  // Work backwards to the first point in the current uninterrupted cycle.
  let start=points.length-1
  while(start>0 && points.length-start<121) {
    const p=points[start-1],next=points[start]
    if(!p || p.group!==last.group || p.reset!==last.reset || p.at>=next.at ||
      p.used>next.used || last.at-p.at>120*minute) break
    start--
  }
  const series=points.slice(start)
  if(series.some(p=>incomplete(p) || !Number.isFinite(p.used) || p.used<0 || !Number.isFinite(p.at)))
    return unavailable('incomplete')
  if(series.length<3 || last.at-series[0].at<15*minute || last.used===series[0].used) return null
  if(last.used===series.at(-2).used) return unavailable('idle')

  const slopes=[]
  for(let i=1;i<series.length;i++) {
    for(let j=0;j<i;j++)
      slopes.push((series[i].used-series[j].used)/(series[i].at-series[j].at))
  }
  slopes.sort((a,b)=>a-b)
  const rate=quantile(slopes,0.5),slow=quantile(slopes,0.25),fast=quantile(slopes,0.75)
  // An IQR wider than the typical rate cannot support a useful countdown.
  const spread=(fast-slow)/rate
  const remaining=slope=>Math.max(0,last.at+(100-last.used)/slope-now)
  if(!(slow>0) || spread>1 || !Number.isFinite(remaining(slow))) return unavailable('wide-spread')
  const eta=remaining(rate)
  const base=eta===0?{eta,risk:true,depleted:true,rate}:{eta,risk:now+eta<last.reset}
  return prediction(base,{...(eta>0?{rate}:{}),etaLow:remaining(fast),etaHigh:remaining(slow),reliable:true,
    confidence:spread<=0.25?'high':'medium',uncertaintyReason:null,idle:false},options.details)
}

function eligible(item) {
  return item && !incomplete(item) && item.live!==false && item.fresh!==false &&
    !item.expired && !item.error && !item.sourceError && item.status!=='error' &&
    !item.risk && !item.depleted && !item.prediction?.risk && !item.prediction?.depleted &&
    !Number.isFinite(item.savedAt)
}

// A compatibility list can be shared or keyed by driver (then optionally group).
function compatibleWith(models,driver,group,model) {
  if(models==null) return null
  const pool=Array.isArray(models)?models:models[driver]
  const allowed=Array.isArray(pool)?pool:pool?.[group.name]
  return Array.isArray(allowed) && allowed.includes(model) &&
    (!Array.isArray(group.models) || group.models.includes(model))
}

export function recommendSwitch(rows,{currentDriver,currentModel,compatibleModels,now}={}) {
  let best=null
  for(const row of Array.isArray(rows)?rows:[]) {
    const at=now??row?.asOf
    if(!Number.isFinite(at) || !eligible(row) || !row.driver || !(row.name || row.id) || !Array.isArray(row.groups) ||
      (row.status && row.status!=='enabled') || canonicalDriver(row.driver)===canonicalDriver(currentDriver)) continue
    for(const group of row.groups) {
      if(!eligible(group) || !group.name || !Array.isArray(group.windows) || !group.windows.length || hasMissingExpectedWeekly(row,group)) continue
      const compatible=compatibleWith(compatibleModels,row.driver,group,currentModel)
      if(compatible===false) continue
      const verified=row.live===true || row.verified===true || group.verified===true
      if(!group.windows.every(w=>{
        if(!eligible(w) || (!verified && w.verified!==true)) return false
        const checked=w.checked??group.checked??row.checked
        return Number.isFinite(checked) && checked<=at && at-checked<=30*minute &&
          Number.isFinite(w.reset) && w.reset>at && Number.isFinite(w.used) && w.used>=0 && w.used<100
      })) continue
      const tightest=group.windows.reduce((a,b)=>a.used>=b.used?a:b)
      const score=100-tightest.used
      if(score<=25 || (best && best.score>=score)) continue
      best={driver:row.driver,account:row.name??row.id,group:group.name,score,risk:false,compatible,
        rationale:{reason:'highest-minimum-remaining',remainingPercent:score,
          limitingWindow:tightest.key??tightest.label??null,reset:tightest.reset,
          checked:tightest.checked??group.checked??row.checked,model:currentModel??null},manualOnly:true}
    }
  }
  return best
}

// One decision per cycle, at the supplied cutoff or the last pre-outcome reading.
// A null actualDepletionAt means the cycle reset without depletion.
export function evaluateForecastAccuracy(cycles=[]) {
  let covered=0,falseAlarms=0,missedDepletions=0,totalError=0,errors=0
  for(const cycle of cycles) {
    const points=cycle.points??[]
    const actual=cycle.actualDepletionAt===undefined?points.find(p=>p.used>=100)?.at:cycle.actualDepletionAt
    const depleted=Number.isFinite(actual)
    const observations=points.filter(p=>(!depleted || p.at<actual) && (cycle.now==null || p.at<=cycle.now))
    const now=depleted && cycle.now>=actual?observations.at(-1)?.at:cycle.now??observations.at(-1)?.at
    const estimate=forecast(observations,now)
    if(estimate?.reliable) {
      covered++
      if(depleted) {
        totalError+=Math.abs(now+estimate.eta-actual)
        errors++
      }
    }
    if(estimate?.risk && !depleted) falseAlarms++
    if(!estimate?.risk && depleted) missedDepletions++
  }
  return {cycles:cycles.length,maeMs:errors?totalError/errors:null,falseAlarms,missedDepletions,
    coverage:cycles.length?covered/cycles.length:0}
}
