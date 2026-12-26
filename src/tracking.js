import {accounts,clamp,minute} from './model.js'

export const TRACKING_SCHEMA=2
const key=r=>JSON.stringify([r.environmentId,r.driver,r.id])
const retention=30*1440*minute
const nonempty=value=>typeof value==='string'&&value.trim().length>0
const safeText=value=>nonempty(value)&&!/[^\s@]+@[^\s@]+\.[^\s@]+/.test(value)
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)
const validCheck=(checked,now)=>Number.isFinite(checked)&&checked<=now+minute&&checked+retention>now
const generation=n=>Number.isSafeInteger(n)&&n>=0

export function loginFingerprint(provider) {
  const account=provider?.usageLimits?.account
  const identity=[provider?.accountId,provider?.accountEmail,provider?.loginId,provider?.account?.id,
    provider?.usageLimits?.accountId,record(account)?account.id:account,account?.email,provider?.profileId]
    .find(value=>nonempty(value)||Number.isFinite(value))
  if(identity===undefined) return null
  let hash=0x811c9dc5
  for(const byte of new TextEncoder().encode(String(identity).trim())) {
    hash=Math.imul(hash^byte,0x01000193)
  }
  return (hash>>>0).toString(16).padStart(8,'0')
}

function snapshotWindow(w,savedAt=w.savedAt) {
  return {
    key:String(w.key),label:safeText(w.label)?w.label:String(w.key),used:clamp(w.used),
    reset:Number.isFinite(w.reset)?w.reset:null,
    ...(safeText(w.unit)?{unit:w.unit}:{}),
    ...(typeof w.required==='boolean'?{required:w.required}:{}),
    ...(Array.isArray(w.models)?{models:w.models.filter(safeText)}:{}),
    ...(safeText(w.kind)?{kind:w.kind}:{}),
    ...(Number.isFinite(w.windowDurationMins)?{windowDurationMins:w.windowDurationMins}:{}),
    ...(Number.isFinite(savedAt)?{savedAt}:{})
  }
}

function readSnapshot(item,now,environmentId) {
  if(!record(item)||!safeText(item.id)||!safeText(item.driver)||!Array.isArray(item.groups)||
    (item.environmentId!=null&&item.environmentId!==environmentId)||
    !Number.isFinite(item.expires)||item.expires<=now) return
  const checked=validCheck(item.checked,now)
  const waiting=item.awaiting===true&&validCheck(item.waitSince,now)
  if(!checked&&!waiting) return
  const groups=[]
  for(const g of checked?item.groups:[]) {
    if(!record(g)||!safeText(g.name)||!Array.isArray(g.windows)) continue
    const windows=[]
    for(const w of g.windows) {
      if(!record(w)||w.key==null||w.key===''||!Number.isFinite(w.used)||
        (w.savedAt!=null&&(!validCheck(w.savedAt,now)||w.savedAt>item.checked))) continue
      if(!safeText(w.key)&&!Number.isFinite(w.key)) continue
      windows.push(snapshotWindow(w))
    }
    if(windows.length) groups.push({name:g.name,windows})
  }
  if(!groups.length&&!waiting) return
  return {
    id:item.id,driver:item.driver,environmentId,
    loginGen:generation(item.loginGen)&&item.loginGen>0?item.loginGen:1,
    loginHash:typeof item.loginHash==='string'&&/^[a-f0-9]{8}$/.test(item.loginHash)?item.loginHash:null,
    ...(generation(item.loginGeneration)?{loginGeneration:item.loginGeneration}:{}),
    ...(checked?{checked:item.checked}:{}),
    ...(waiting?{waitSince:item.waitSince}:{}),
    expires:item.expires,groups,status:['enabled','disabled','missing'].includes(item.status)?item.status:(item.awaiting?'disabled':'enabled'),
    ...(typeof item.awaiting==='boolean'?{awaiting:item.awaiting}:{})
  }
}

export function migrateTracking(raw,now,environmentId=null) {
  const envelope=raw?.schema===TRACKING_SCHEMA&&Array.isArray(raw.snapshots)
  const scope=environmentId??(envelope&&nonempty(raw.environmentId)?raw.environmentId:'')
  const items=Array.isArray(raw)?raw:envelope&&(raw.environmentId??scope)===scope?raw.snapshots:[]
  const snapshots=[]
  for(const item of items) {
    const snapshot=readSnapshot(item,now,scope)
    if(snapshot) snapshots.push(snapshot)
  }
  return {schema:TRACKING_SCHEMA,environmentId:scope,snapshots}
}

export function removeProfileSnapshot(previous,driver,id) {
  const keep=item=>item?.driver!==driver||item.id!==id
  if(Array.isArray(previous)) return previous.filter(keep)
  if(previous?.schema===TRACKING_SCHEMA&&Array.isArray(previous.snapshots))
    return {...previous,snapshots:previous.snapshots.filter(keep)}
  return []
}

// Keep optional quota metadata even when the display model only supplies percentages.
function currentGroups(p,now) {
  const groups=accounts([{...p,enabled:true}],now)[0].groups
  const metadata=new Map()
  for(const w of Array.isArray(p.usageLimits?.windows)?p.usageLimits.windows:[]) {
    if(Number.isFinite(w?.usedPercent)) metadata.set(String(w.id??w.key??w.label??w.kind),w)
  }
  for(const g of groups) {
    g.windows=g.windows.filter(w=>safeText(w.key))
    for(const w of g.windows) {
      const source=metadata.get(w.key)
      if(!source) continue
      for(const field of ['unit','required','models']) if(w[field]===undefined&&source[field]!==undefined) w[field]=source[field]
    }
  }
  return groups.filter(g=>g.windows.length)
}

// Missing windows retain their own timestamp. A partial reply cannot refresh them.
function mergeWindows(current,last,now) {
  const groups=current.map(g=>({name:g.name,windows:g.windows.map(w=>snapshotWindow(w))}))
  for(const old of last?.groups??[]) {
    let group=groups.find(g=>g.name===old.name)
    for(const w of old.windows) {
      const savedAt=w.savedAt??last.checked
      if(!Number.isFinite(savedAt)||savedAt+retention<=now||group?.windows.some(v=>v.key===w.key)) continue
      if(!group) {
        group={name:old.name,windows:[]}
        groups.push(group)
      }
      group.windows.push(snapshotWindow(w,savedAt))
    }
  }
  return groups
}

function loginState(p,last) {
  const hash=loginFingerprint(p)
  const supplied=generation(p.loginGeneration)?p.loginGeneration:undefined
  const loginChanged=!!last&&(
    (hash!==null&&last.loginHash!==null&&hash!==last.loginHash)||
    supplied>(last.loginGeneration??last.loginGen))
  // Provider counters can start at zero or skip values. Keep the local count separate.
  const loginGeneration=supplied??last?.loginGeneration
  return {
    loginChanged,
    loginGen:(last?.loginGen??1)+Number(loginChanged),
    loginHash:hash??(loginChanged?null:last?.loginHash??null),
    ...(loginGeneration!==undefined?{loginGeneration}:{})
  }
}

export function track(previous,providers,now,options={}) {
  const environmentId=options.environmentId||''
  const removed=new Set(options.removedIds??[])
  const deleted=new Set()
  if(Array.isArray(providers)) for(const p of providers) {
    if(p?.removed===true) deleted.add(key({environmentId,driver:p.driver,id:p.instanceId}))
  }
  const saved=new Map()
  for(const snapshot of migrateTracking(previous,now,environmentId).snapshots) {
    const k=key(snapshot)
    if(!removed.has(snapshot.id)&&!deleted.has(k)) saved.set(k,snapshot)
  }
  if(!Array.isArray(providers)) {
    const cache=[...saved.values()]
    return {rows:cache.map(s=>({...s,name:s.id,live:false,listError:true})),cache}
  }
  const rows=[],cache=[]
  const seen=new Set()
  for(const p of providers) {
    if(!safeText(p?.instanceId)||!safeText(p.driver)||removed.has(p.instanceId)) continue
    const profile={id:p.instanceId,driver:p.driver,environmentId}
    const k=key(profile)
    if(seen.has(k)||deleted.has(k)) continue
    seen.add(k)
    const prior=saved.get(k)
    saved.delete(k)
    if(generation(p.loginGeneration)&&p.loginGeneration<prior?.loginGeneration) {
      cache.push(prior)
      rows.push({...prior,name:prior.id,live:false})
      continue
    }
    const {loginChanged,...login}=loginState(p,prior)
    const identity={...profile,...login}
    const last=loginChanged?undefined:prior
    const status=p.enabled===false?'disabled':'enabled'
    const limits=p.usageLimits
    const checked=Date.parse(limits?.checkedAt)
    const good=validCheck(checked,now)&&!limits.error&&limits.status!=='error'
    const current=currentGroups(p,now)
    const newer=good&&current.length>0&&(!last||(!last.awaiting&&checked===last.checked&&status==='enabled')||
      ((!Number.isFinite(last.checked)||checked>last.checked)&&(!Number.isFinite(last.waitSince)||checked>last.waitSince)))
    // Keep names from the current T3 session only. Never persist provider objects.
    const snapshot=newer?{...identity,checked,expires:checked+retention,
      groups:mergeWindows(current,last,now)}:last?{...last,...login}:(status==='disabled'||loginChanged
        ?{...identity,waitSince:now,expires:now+retention,groups:[],awaiting:true}
        :undefined)
    if(snapshot?.expires>now) cache.push(status==='disabled'?{...snapshot,status,awaiting:true,waitSince:snapshot.awaiting&&Number.isFinite(snapshot.waitSince)?snapshot.waitSince:now}:{...snapshot,status})
    const untimed=!last&&!Number.isFinite(checked)&&!limits?.error&&limits?.status!=='error'
    rows.push({...identity,status,loginChanged,name:p.displayName||p.instanceId,
      groups:snapshot?.groups??(untimed?current:[]),checked:snapshot?.checked,
      live:!!newer&&status==='enabled'&&now-checked<=30*minute})
  }
  for(const snapshot of saved.values()) {
    cache.push({...snapshot,status:'missing',awaiting:true,waitSince:snapshot.awaiting&&Number.isFinite(snapshot.waitSince)?snapshot.waitSince:now})
    rows.push({...snapshot,name:snapshot.id,status:'missing',live:false})
  }
  return {rows,cache}
}
