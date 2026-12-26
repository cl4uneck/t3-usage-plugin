export const minute = 60000
export const drivers = {codex:'Codex',antigravity:'Antigravity',opencode:'OpenCode',claudeAgent:'Claude Code',claude:'Claude Code',pi:'Pi',cursor:'Cursor',muse:'Muse Code',grok:'Grok',fx:'FX',kiro:'Kiro',githubCopilot:'GitHub Copilot'}
export const canonicalDriver = id => { const value=typeof id==='string'?id.trim():''; return value.toLowerCase()==='claude' || value.toLowerCase()==='claudeagent'?'claudeAgent':value.toLowerCase() }
export const driverName = id => Object.hasOwn(drivers,id) ? drivers[id] : id
export const clamp = n => Math.min(100, Math.max(0, n))
export const tone = left => left <= 10 ? 'danger' : left <= 25 ? 'warn' : 'ok'

export function duration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const m = Math.ceil(ms / minute)
  if (m >= 1440) return Math.floor(m/1440)+' д '+Math.floor(m%1440/60)+' ч'
  return (m>=60 ? Math.floor(m/60)+' ч ' : '') + m%60+' мин'
}

export function accounts(providers, now) {
  return (Array.isArray(providers)?providers:[]).filter(p=>p?.enabled!==false && p?.instanceId).map(p=>{
    const limits=p.usageLimits
    const windows=Array.isArray(limits?.windows)?limits.windows:[]
    const groups=new Map()
    for (const w of windows) {
      if (!w || !Number.isFinite(w.usedPercent)) continue
      const key=String(w.id??w.label??w.kind)
      const name=p.driver==='antigravity' && /^gemini-/i.test(key)?'Gemini':
        p.driver==='antigravity' && /^3p-/i.test(key)?'Claude / GPT':driverName(p.driver)
      const reset=Date.parse(w.resetsAt)
      const checked=Date.parse(limits.checkedAt)
      const stale=(Number.isFinite(checked)&&now-checked>30*minute) || !!limits.error || limits.status==='error' || (Number.isFinite(reset)&&reset<=now)
      const label=w.kind==='weekly'?'7d':w.windowDurationMins===300 || /-5h$/.test(key)?'5h':w.label||key
      if (!groups.has(name)) groups.set(name,[])
      groups.get(name).push({key,label,used:clamp(w.usedPercent),reset,checked,stale,kind:w.kind,windowDurationMins:w.windowDurationMins})
    }
    return {id:p.instanceId,driver:p.driver,name:p.displayName || p.instanceId,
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
  const win=group.windows.reduce((worst,w)=>!worst||w.used>worst.used?w:worst,null)
  return win?{...win,group:group.name}:null
}

export function suggest(rows) {
  return rows.flatMap(r=>r.groups.map(g=>{
    const eligible=g.windows.length>0 && g.windows.every(w=>!w.stale && !w.prediction?.risk)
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

const isWeekly = w => w?.kind === 'weekly' || /-weekly$/.test(String(w?.key ?? '')) || w?.label === '7 дней'
const isFiveHour = w => /-5h$/.test(String(w?.key ?? '')) || w?.label === '5 часов' || w?.windowDurationMins === 300

export function shortWindowLabel(win, lang = 'en') {
  const ru = lang === 'ru'
  if (!win) return ''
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

export function providerBarItems(rows, hiddenDrivers = [], used = false, lang = 'en') {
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
    let checked = null
    for (const r of list) {
      if (Number.isFinite(r.checked) && (checked === null || r.checked > checked)) checked = r.checked
      for (const g of Array.isArray(r.groups) ? r.groups : []) {
        for (const w of Array.isArray(g?.windows) ? g.windows : []) {
          if (!w || w.stale || !Number.isFinite(w.used)) continue
          if (Number.isFinite(w.checked) && (checked === null || w.checked > checked)) checked = w.checked
          fresh.push({
            key: w.key, shortLabel: shortWindowLabel(w, lang), label: w.label, used: w.used,
            remaining: 100 - w.used, stale: false, reset: w.reset, group: g.name, accountName: r.name,
            value: used ? w.used : 100 - w.used, _w: w
          })
        }
      }
    }
    const tightest = arr => arr.reduce((a, x) => !a || x.used > a.used ? x : a, null)
    const short = tightest(fresh.filter(x => isFiveHour(x._w)))
    const weekly = tightest(fresh.filter(x => !isFiveHour(x._w) && isWeekly(x._w)))
    const picked = [short, weekly].filter(Boolean)
    if (picked.length < 2) {
      const others = fresh.filter(x => !picked.includes(x) && !isFiveHour(x._w) && !isWeekly(x._w))
        .sort((a, b) => b.used - a.used)
      for (const x of others) {
        if (picked.length >= 2) break
        if (!picked.some(p => p.shortLabel === x.shortLabel)) picked.push(x)
      }
    }
    const windows = picked.map(({ _w, ...x }) => x)
    return {
      driver, name: driverName(driver), accountsCount: list.length, windows,
      worstRemaining: fresh.length ? Math.min(...fresh.map(x => x.remaining)) : null,
      stale: fresh.length === 0, checked
    }
  })
}
