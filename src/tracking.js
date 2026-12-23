import {accounts,clamp,minute} from './model.js'

// One local snapshot per environment, driver and provider instance.
const key=r=>JSON.stringify([r.driver,r.id])
const retention=30*1440*minute
const nonempty=value=>typeof value==='string'&&value.trim().length>0
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)
const validCheck=(checked,now)=>Number.isFinite(checked)&&checked<=now+minute&&checked+retention>now

function snapshotWindow(w,savedAt=w.savedAt) {
  return {
    key:String(w.key),label:String(w.label??w.key),used:clamp(w.used),
    reset:Number.isFinite(w.reset)?w.reset:null,
    ...(w.kind!==undefined?{kind:String(w.kind)}:{}),
    ...(Number.isFinite(w.windowDurationMins)?{windowDurationMins:w.windowDurationMins}:{}),
    ...(Number.isFinite(savedAt)?{savedAt}:{})
  }
}

function readSnapshot(item,now) {
  if(!record(item)||!nonempty(item.id)||!nonempty(item.driver)||!Array.isArray(item.groups)||
    !Number.isFinite(item.expires)||item.expires<=now) return
  const checked=validCheck(item.checked,now)
  const waiting=item.awaiting===true&&Number.isFinite(item.waitSince)&&item.waitSince<=now+minute
  if(!checked&&!waiting) return
  const groups=[]
  for(const g of item.groups) {
    if(!record(g)||!nonempty(g.name)||!Array.isArray(g.windows)) continue
    const windows=[]
    for(const w of g.windows) {
      if(!record(w)||w.key==null||w.key===''||!Number.isFinite(w.used)||
        (Number.isFinite(w.savedAt)&&w.savedAt+retention<=now)) continue
      if([w.key,w.label,w.kind].some(v=>v!=null&&typeof v==='object')) continue
      windows.push(snapshotWindow(w))
    }
    if(windows.length) groups.push({name:g.name,windows})
  }
  if(!groups.length&&item.awaiting!==true) return
  return {
    id:item.id,driver:item.driver,
    ...(checked?{checked:item.checked}:{}),
    ...(waiting?{waitSince:item.waitSince}:{}),
    expires:item.expires,groups,status:['enabled','disabled','missing'].includes(item.status)?item.status:(item.awaiting?'disabled':'enabled'),
    ...(typeof item.awaiting==='boolean'?{awaiting:item.awaiting}:{})
  }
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

export function track(previous,providers,now) {
  const saved=new Map()
  if(Array.isArray(previous)) for(const item of previous) {
    const snapshot=readSnapshot(item,now)
    if(snapshot) saved.set(key(snapshot),snapshot)
  }
  if(!Array.isArray(providers)) return {rows:[...saved.values()].map(s=>({...s,name:s.id,status:s.status,live:false})),cache:[...saved.values()]}
  const rows=[],cache=[]
  const seen=new Set()
  for(const p of Array.isArray(providers)?providers:[]) {
    if(!p?.instanceId || !p.driver) continue
    const identity={id:p.instanceId,driver:p.driver}
    const k=key(identity)
    if(seen.has(k)) continue
    seen.add(k)
    const last=saved.get(k)
    saved.delete(k)
    const status=p.enabled===false?'disabled':'enabled'
    const limits=p.usageLimits
    const checked=Date.parse(limits?.checkedAt)
    const good=validCheck(checked,now)&&!limits.error&&limits.status!=='error'
    const current=accounts([{...p,enabled:true}],now)[0].groups
    const newer=good&&current.length>0&&(!last||(!last.awaiting&&checked===last.checked&&status==='enabled')||
      ((!Number.isFinite(last.checked)||checked>last.checked)&&(!Number.isFinite(last.waitSince)||checked>last.waitSince)))
    // Keep names from the current T3 session only. Never persist provider objects.
    const snapshot=newer?{...identity,checked,expires:checked+retention,
      groups:mergeWindows(current,last,now)}:last??(status==='disabled'
        ?{...identity,waitSince:now,expires:now+retention,groups:[],awaiting:true}
        :undefined)
    if(snapshot?.expires>now) cache.push(status==='disabled'?{...snapshot,status,awaiting:true,waitSince:snapshot.awaiting&&Number.isFinite(snapshot.waitSince)?snapshot.waitSince:now}:{...snapshot,status})
    const untimed=!last&&!Number.isFinite(checked)&&!limits?.error&&limits?.status!=='error'
    rows.push({...identity,status,name:p.displayName||p.instanceId,
      groups:snapshot?.groups??(untimed?current:[]),checked:snapshot?.checked,
      live:!!newer&&status==='enabled'&&now-checked<=30*minute})
  }
  for(const snapshot of saved.values()) {
    cache.push({...snapshot,status:'missing',awaiting:true,waitSince:snapshot.awaiting&&Number.isFinite(snapshot.waitSince)?snapshot.waitSince:now})
    rows.push({...snapshot,name:snapshot.id,status:'missing',live:false})
  }
  return {rows,cache}
}
