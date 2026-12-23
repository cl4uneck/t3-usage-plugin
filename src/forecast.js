import {minute} from './model.js'

// Retain only the current reset cycle and at most two hours, in RAM.
export function sample(previous, used, now, reset) {
  if (!Number.isFinite(used) || !Number.isFinite(now) || !Number.isFinite(reset) || reset<=now) return []
  const last = previous?.at(-1)
  if (!last || last.reset!==reset || last.used>used || last.at>now) return [{at:now,used,reset}]
  if (now===last.at || (now-last.at < minute && used===last.used)) return previous
  return [...previous.filter(p=>now-p.at<=120*minute),{at:now,used,reset}].slice(-121)
}

export function forecast(points, now) {
  const first=points?.[0], last=points?.at(-1)
  if (!first || points.length<3 || last.at-first.at<15*minute || now-last.at>10*minute ||
      last.used<=first.used || last.used>=100 || now>=last.reset) return null
  const depletionAt=last.at+(100-last.used)*(last.at-first.at)/(last.used-first.used)
  if(depletionAt<=now) return null
  return {eta:depletionAt-now, risk:depletionAt<last.reset}
}
