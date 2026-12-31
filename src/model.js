export const minute = 60000
export const drivers = {codex:'Codex',antigravity:'Antigravity',opencode:'OpenCode',claudeAgent:'Claude Code',claude:'Claude Code',pi:'Pi',cursor:'Cursor',muse:'Muse Code',grok:'Grok',fx:'FX',kiro:'Kiro',githubCopilot:'GitHub Copilot'}
export const canonicalDriver = id => { const value=typeof id==='string'?id.trim():''; return value.toLowerCase()==='claude' || value.toLowerCase()==='claudeagent'?'claudeAgent':value.toLowerCase() }
export const driverName = id => Object.hasOwn(drivers,id) ? drivers[id] : id
export const clamp = n => Math.min(100, Math.max(0, n))

// Display only. Advice and alerts have independent thresholds.
export const DEFAULT_COLOR_THRESHOLDS = Object.freeze({warn:25,danger:10})
export function normalizeColorThresholds(raw) {
  const {warn,danger}=raw??{}
  return Number.isFinite(warn) && Number.isFinite(danger) && 1<=danger && danger<warn && warn<=95
    ? {warn,danger} : DEFAULT_COLOR_THRESHOLDS
}

export function tone(left, thresholds) {
  const {warn,danger}=normalizeColorThresholds(thresholds)
  return left<=danger?'danger':left<=warn?'warn':'ok'
}

export function windowFreshness(win, checked, now) {
  const carried=Number.isFinite(win.savedAt)
  const at=carried?win.savedAt:Number.isFinite(win.checked)?win.checked:checked
  const ageMs=Number.isFinite(at)?Math.max(0,now-at):null
  let reason='ok'
  if (carried) reason='carried'
  else if (Number.isFinite(win.reset) && win.reset<=now) reason='expired-reset'
  else if (win.sourceError || win.error || win.status==='error') reason='source-error'
  else if (ageMs===null) reason='missing-timestamp'
  else if (ageMs>30*minute || at>now+minute) reason='aged'
  else if (win.stale || win.live===false) reason='source-error'
  return {stale:reason!=='ok',reason,ageMs}
}

export function formatAge(ageMs, lang = 'en') {
  if (!Number.isFinite(ageMs) || ageMs<0) return '—'
  const minutes=Math.floor(ageMs/minute)
  const unit=minutes>=1440?2:minutes>=60?1:0
  const value=minutes?Math.floor(minutes/[1,60,1440][unit]):'<1'
  if (lang==='ru') return value+' '+['мин','ч','д'][unit]+(minutes?' назад':'')
  if (lang==='zh') return value+['分钟','小时','天'][unit]+(minutes?'前':'')
  return value+['m','h','d'][unit]+(minutes?' ago':'')
}

export function duration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const m = Math.ceil(ms / minute)
  if (m >= 1440) return Math.floor(m/1440)+' д '+Math.floor(m%1440/60)+' ч'
  return (m>=60 ? Math.floor(m/60)+' ч ' : '') + m%60+' мин'
}

const resetTime=w=>Number.isFinite(w.reset)?w.reset:Infinity
const strictestFirst=(a,b)=>b.used-a.used || resetTime(a)-resetTime(b) || 0
const tightest=arr=>arr.reduce((best,w)=>!best || strictestFirst(w,best)<0?w:best,null)

function claudeFamily(text) {
  const family=String(text).match(/(?:^|[^a-z])(opus|sonnet|haiku)(?![a-z])/i)?.[1]
  return family?family[0].toUpperCase()+family.slice(1).toLowerCase():''
}

function modelNames(w) {
  const names=[w.model,...(Array.isArray(w.models)?w.models:[])]
    .filter(s=>typeof s==='string' && s.trim()).map(s=>s.trim())
  return [...new Set(names)].sort()
}

function addLimit(windows, win) {
  const shared=windows.find(w=>w.key===win.key || (
    w.models.length && win.models.length &&
    (w.models.length!==win.models.length || w.models.some((m,i)=>m!==win.models[i])) &&
    w.unit===win.unit && w.kind===win.kind && w.windowDurationMins===win.windowDurationMins &&
    isWeekly(w)===isWeekly(win) && isFiveHour(w)===isFiveHour(win) &&
    w.used===win.used && Object.is(w.reset,win.reset)
  ))
  if (!shared) {
    windows.push(win)
    return
  }
  const models=[...new Set([...shared.models,...win.models])].sort()
  const stale=shared.stale || win.stale
  if (strictestFirst(win,shared)<0) Object.assign(shared,win)
  Object.assign(shared,{models,stale})
}

export function accounts(providers, now) {
  return (Array.isArray(providers)?providers:[]).filter(p=>p?.enabled!==false && p?.instanceId).map(p=>{
    const limits=p.usageLimits
    const windows=Array.isArray(limits?.windows)?limits.windows:[]
    const checked=Date.parse(limits?.checkedAt)
    const claude=canonicalDriver(p.driver)==='claudeAgent'
    const groups=new Map()
    for (const w of windows) {
      if (!w || !Number.isFinite(w.usedPercent)) continue
      const models=modelNames(w)
      const fallback=w.label??w.kind
      const key=String(w.id??w.key??(claude && models.length?[fallback,...models].join('-'):fallback))
      const name=p.driver==='antigravity' && /^gemini-/i.test(key)?'Gemini':
        p.driver==='antigravity' && /^3p-/i.test(key)?'Claude / GPT':driverName(p.driver)
      const reset=Date.parse(w.resetsAt)
      const {stale}=windowFreshness({reset,stale:w.stale,sourceError:w.sourceError || limits.error || limits.status==='error'},checked,now)
      if (!models.length && claude) {
        const family=claudeFamily(key+' '+(w.label??''))
        if (family) models.push(family)
      }
      const win={key,label:w.label||key,used:clamp(w.usedPercent),reset,checked,stale,
        kind:w.kind,windowDurationMins:w.windowDurationMins,unit:w.unit||'percent',models}
      if (isWeekly(win)) win.label='7d'
      else if (isFiveHour(win)) win.label='5h'
      if (!groups.has(name)) groups.set(name,[])
      addLimit(groups.get(name),win)
    }
    if (claude) {
      for (const wins of groups.values()) for (const w of wins) {
        if (w.models.length===1) w.model=w.models[0]
        if (isWeekly(w)) w.label=shortWindowLabel(w)
      }
    }
    return {id:p.instanceId,driver:p.driver,name:p.displayName || p.instanceId,asOf:now,
      groups:[...groups].map(([name,windows])=>({name,windows}))}
  })
}

export function compactQuota(row,model) {
  if(!row) return null
  const id=String(model??'').toLowerCase()
  let group=row.groups.length===1?row.groups[0]:null
  if(row.driver==='antigravity') {
    const pool=/claude|gpt/.test(id)?'Claude / GPT':id.includes('gemini')?'Gemini':null
    if(pool) group=row.groups.find(g=>g.name===pool)
  }
  if(!group) return null
  // The tightest applicable window determines whether the group can run.
  if(group.windows.some(w=>w.stale)) return null
  const win=tightest(group.windows)
  return win?{...win,group:group.name}:null
}

export function hasMissingExpectedWeekly(row, group) {
  if (group.incomplete===true) return true
  const wins=Array.isArray(group.windows)?group.windows:[]
  return ['codex','claudeAgent','antigravity'].includes(canonicalDriver(row.driver)) &&
    wins.some(isFiveHour) && !wins.some(w=>isWeekly(w) && !Number.isFinite(w.savedAt))
}

export function suggest(rows, now) {
  return rows.flatMap(r=>r.groups.map(g=>{
    const at=now??r.asOf??Date.now()
    const eligible=g.windows.length>0 && !hasMissingExpectedWeekly(r,g) &&
      g.windows.every(w=>!w.stale && !w.prediction?.risk && !(Number.isFinite(w.reset) && w.reset<=at))
    return {name:g.name,account:r.name,score:eligible?Math.min(...g.windows.map(w=>100-w.used)):0}
  })).filter(g=>g.score>25).sort((a,b)=>b.score-a.score)[0]
}

const pos=v=>Number.isFinite(v)&&v>0?v:0
export const tokens=b=>['uncachedInput','cacheRead','cacheWrite','output'].reduce((s,k)=>s+pos(b[k]),0)
export function totals(buckets) {
  const sum=k=>buckets.reduce((v,b)=>v+pos(b[k]),0)
  const valid=b=>Number.isFinite(b.costUsd)&&b.costUsd>=0&&!(b.costUsd===0&&(b.unpriced===true||(Number.isFinite(b.unpricedRecords)&&b.unpricedRecords>0)))
  return {tokens:buckets.reduce((v,b)=>v+tokens(b),0), input:sum('uncachedInput'),output:sum('output'),
    cache:sum('cacheRead')+sum('cacheWrite'),cost:buckets.reduce((v,b)=>v+(valid(b)?b.costUsd:0),0),priced:buckets.some(valid),unpriced:buckets.some(b=>b.unpriced===true||(Number.isFinite(b.unpricedRecords)&&b.unpricedRecords>0)||!valid(b))}
}

const isWeekly = w => w?.kind==='weekly' || w?.kind==='7d' || w?.windowDurationMins===10080 ||
  /(?:^|[-_])(weekly|7d)(?:$|[-_])/i.test(w?.key) || /^(weekly\b|7d\b|7 дней)/i.test(w?.label)
const isFiveHour = w => w?.kind==='5h' || w?.windowDurationMins===300 ||
  /(?:^|[-_])5h(?:$|[-_])/i.test(w?.key) || /^(5h\b|5 часов)/i.test(w?.label)

function weeklyModel(win) {
  if (!isWeekly(win)) return ''
  const names=modelNames(win)
  if (names.length) {
    const families=names.map(claudeFamily)
    return families.every(Boolean)?[...new Set(families)].join(' / '):win.model||''
  }
  return claudeFamily(win.key+' '+win.label)
}

export function shortWindowLabel(win, lang = 'en') {
  const ru = lang === 'ru'
  if (!win) return ''
  const model=weeklyModel(win)
  if (model) return (ru?'7д':'7d')+' · '+model
  const m = win.windowDurationMins
  if (Number.isFinite(m) && m > 0) {
    if (m % 1440 === 0) return m / 1440 + (ru ? 'д' : 'd')
    if (m % 60 === 0) return m / 60 + (ru ? 'ч' : 'h')
    if (m > 60) return Math.floor(m / 60) + (ru ? 'ч ' : 'h ') + m % 60 + (ru ? 'м' : 'm')
    return m + (ru ? 'м' : 'm')
  }
  if (isFiveHour(win)) return ru ? '5ч' : '5h'
  if (isWeekly(win)) return ru ? '7д' : '7d'
  return win.label || win.key
}

export function windowLabel(win, lang = 'en') {
  const model=weeklyModel(win)
  if (model) return (lang==='ru'?'7 дней':lang==='zh'?'7天':'Weekly')+' · '+model
  if (lang === 'ru' && isFiveHour(win)) return '5 часов'
  if (lang === 'ru' && isWeekly(win)) return '7 дней'
  return shortWindowLabel(win, lang)
}

export function formatResetTime(resetMs, lang = 'en', now = Date.now()) {
  if (!Number.isFinite(resetMs)) return '—'
  const d = new Date(resetMs)
  const p = n => String(n).padStart(2, '0')
  const hm = p(d.getHours()) + ':' + p(d.getMinutes())
  const t = new Date(Number.isFinite(now) ? now : Date.now())
  const same = d.getFullYear() === t.getFullYear() && d.getMonth() === t.getMonth() && d.getDate() === t.getDate()
  if (same) return hm
  const day = lang === 'ru' ? p(d.getDate()) + '.' + p(d.getMonth() + 1) : p(d.getMonth() + 1) + '-' + p(d.getDate())
  return day + ' ' + hm
}

export function providerBarItems(rows, hiddenDrivers = [], used = false, lang = 'en', now) {
  const hidden = new Set((Array.isArray(hiddenDrivers) ? hiddenDrivers : []).map(canonicalDriver))
  const byDriver = new Map()
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || !r.driver || hidden.has(canonicalDriver(r.driver))) continue
    if (r.status === 'disabled' || r.status === 'missing') continue
    if (!byDriver.has(r.driver)) byDriver.set(r.driver, [])
    byDriver.get(r.driver).push(r)
  }
  return [...byDriver].map(([driver, list]) => {
    const fresh = []
    const staleWeekly = []
    let staleShort = null
    let checked = null
    let incompleteWeekly = false
    for (const r of list) {
      if (Number.isFinite(r.checked) && (checked === null || r.checked > checked)) checked = r.checked
      for (const g of Array.isArray(r.groups) ? r.groups : []) {
        if (!g) continue
        if (hasMissingExpectedWeekly(r,g)) incompleteWeekly=true
        for (const w of Array.isArray(g?.windows) ? g.windows : []) {
          if (!w) continue
          if (isFiveHour(w)) staleShort = staleShort ?? shortWindowLabel(w, lang)
          else if (isWeekly(w) && Number.isFinite(w.used) && !Number.isFinite(w.savedAt)) {
            const at = Number.isFinite(now) ? now : (Number.isFinite(r.asOf) ? r.asOf : null)
            const expired = w.freshnessReason === 'expired-reset' || (Number.isFinite(at) && Number.isFinite(w.reset) && w.reset <= at)
            if (!expired) staleWeekly.push({
              key: w.key, shortLabel: shortWindowLabel(w, lang), label: w.label, used: w.used,
              remaining: 100 - w.used, stale: true, reset: w.reset, group: g.name, accountName: r.name,
              value: used ? w.used : 100 - w.used, _w: w
            })
          }
          if (w.stale || !Number.isFinite(w.used)) continue
          if (Number.isFinite(w.checked) && (checked === null || w.checked > checked)) checked = w.checked
          fresh.push({
            key: w.key, shortLabel: shortWindowLabel(w, lang), label: w.label, used: w.used,
            remaining: 100 - w.used, stale: false, reset: w.reset, group: g.name, accountName: r.name,
            value: used ? w.used : 100 - w.used, _w: w
          })
        }
      }
    }
    const short = tightest(fresh.filter(x => isFiveHour(x._w)))
    const weekly = tightest(fresh.filter(x => !isFiveHour(x._w) && isWeekly(x._w)))
    const unknownShort = !short ? staleShort : null
    const lastWeeklyRaw = fresh.length === 0 ? tightest(staleWeekly) : null
    const lastWeekly = lastWeeklyRaw ? (({ _w, ...x }) => x)(lastWeeklyRaw) : null
    const staleFallback = lastWeekly ? {unknownShort: staleShort, weekly: lastWeekly} : null
    const picked = [short, weekly].filter(Boolean)
    if (picked.length < 2) {
      const others = fresh.filter(x => !picked.includes(x) && !isFiveHour(x._w) && !isWeekly(x._w))
        .sort(strictestFirst)
      for (const x of others) {
        if (picked.length >= 2) break
        if (!picked.some(p => p.shortLabel === x.shortLabel)) picked.push(x)
      }
    }
    const windows = picked.map(({ _w, ...x }) => x)
    return {
      driver, name: driverName(driver), accountsCount: list.length, windows,
      worstRemaining: fresh.length ? Math.min(...fresh.map(x => x.remaining)) : null,
      stale: fresh.length === 0, checked, incompleteWeekly, unknownShort, staleFallback
    }
  })
}
