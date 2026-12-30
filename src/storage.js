import React,{useCallback} from 'react'
import {compactHistoryEntries,decodeHistoryStore,encodeHistoryStore,historyStorageKey} from './historyStore.js'

const prefix='t3-usage-monitor:'
const isHistoryKey=key=>key.startsWith('history-v1-')
const serialize=(key,value)=>JSON.stringify(isHistoryKey(key)&&value?encodeHistoryStore(value):value)

function parseStored(key,raw) {
  if(raw===null)return {raw}
  const parsed=JSON.parse(raw)
  if(!isHistoryKey(key))return {raw,value:parsed}
  const value=decodeHistoryStore(parsed)
  if(historyStorageKey(value.environmentId)!==key)throw new Error('History environment mismatch')
  return {raw,value,legacy:parsed.schema===1}
}

export function normalizeCompanionPopoutUrl(raw) {
  // Match the literal authority and path before a URL parser can rewrite them.
  const match=typeof raw==='string'&&/^http:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})\/popout$/.exec(raw)
  return match&&Number(match[1])<=65535?raw:''
}

export function normalizeCompanion(raw) {
  return {popoutMode:raw?.popoutMode==='win03'?'win03':'disabled',
    popoutUrl:normalizeCompanionPopoutUrl(raw?.popoutUrl)}
}

export function normalizeAlerts(raw) {
  const {warnPct,criticalPct,preResetMins}=raw??{}
  const valid=Number.isInteger(warnPct)&&Number.isInteger(criticalPct)&&
    criticalPct>=0&&criticalPct<warnPct&&warnPct<=100
  const time=(value,fallback)=>typeof value==='string'&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)?value:fallback
  return {
    enabled:raw?.enabled===true,warnPct:valid?warnPct:20,criticalPct:valid?criticalPct:10,
    depletedOnly:raw?.depletedOnly===true,
    preResetMins:Array.isArray(preResetMins)?[5,15,30].filter(n=>preResetMins.includes(n)):[15],
    quietHoursEnabled:raw?.quietHoursEnabled===true,
    quietStart:time(raw?.quietStart,'23:00'),quietEnd:time(raw?.quietEnd,'08:00'),
    systemNotify:raw?.systemNotify===true,
  }
}

const cache=new Map()
const listeners=new Map()
const healthListeners=new Set()
const healthy=Object.freeze({corruptedKeys:Object.freeze([]),writeErrors:0,lastError:null})
let health=healthy
let listening=false

function updateHealth(next) {
  health=Object.freeze(next)
  // A corrupt value can be discovered while React reads a snapshot.
  if(healthListeners.size) queueMicrotask(()=>{ for(const fn of healthListeners) fn() })
}

function writeFailed(error) {
  updateHealth({...health,writeErrors:health.writeErrors+1,lastError:error?.name||'Error'})
}

export function getStorageHealth() {
  return health
}

export function clearStorageHealth() {
  updateHealth(healthy)
}

function subscribeHealth(fn) {
  healthListeners.add(fn)
  return ()=>healthListeners.delete(fn)
}

export function useStorageHealth() {
  return React.useSyncExternalStore(subscribeHealth,getStorageHealth,getStorageHealth)
}

export function hasStorage() {
  try { return !!window.localStorage } catch { return false }
}

function notify(key) {
  for(const fn of listeners.get(key)??[]) fn()
}

function onStorage(event) {
  if(event.storageArea&&(!hasStorage()||event.storageArea!==window.localStorage)) return
  if(event.key===null) {
    resetStorageCache()
    return
  }
  if(!event.key.startsWith(prefix)) return
  const key=event.key.slice(prefix.length)
  if(cache.get(key)?.raw===event.newValue) return
  cache.delete(key)
  notify(key)
}

export function resetStorageCache() {
  cache.clear()
  for(const key of listeners.keys()) notify(key)
}

export function getStored(key,fallback,refresh=false) {
  let entry=cache.get(key)
  if(!entry||refresh) {
    try {
      const raw=window.localStorage.getItem(prefix+key)
      if(!entry||(!entry.memoryOnly&&entry.raw!==raw)) {
        try { entry=parseStored(key,raw) }
        catch {
          entry={raw:null}
          if(!health.corruptedKeys.includes(key))
            updateHealth({...health,corruptedKeys:Object.freeze([...health.corruptedKeys,key])})
        }
      }
    } catch { /* Keep the last usable snapshot when storage is inaccessible. */ }
    entry??={raw:null}
    const previous=cache.get(key)
    cache.set(key,entry)
    if(refresh&&previous!==entry) notify(key)
  }
  return entry.raw===null?fallback:entry.value
}

export function setStored(key,value) {
  const raw=serialize(key,value)
  if(raw===undefined||cache.get(key)?.raw===raw) return
  const entry={raw,value}
  try { window.localStorage.setItem(prefix+key,raw) }
  catch(error) {
    entry.memoryOnly=true
    writeFailed(error)
  }
  cache.set(key,entry)
  notify(key)
}

export function revertStoredCache(key,value) {
  const raw=serialize(key,value)
  if(raw===undefined) {
    cache.delete(key)
    notify(key)
    return
  }
  cache.set(key,{raw,value})
  notify(key)
}

export function removeStored(key) {
  try { window.localStorage.removeItem(prefix+key) }
  catch(error) {
    writeFailed(error)
    return false
  }
  cache.delete(key)
  notify(key)
  return true
}

export function listStoredKeys(keyPrefix='') {
  const keys=new Set()
  try {
    const storage=window.localStorage
    for(let i=0;i<storage.length;i++) {
      const key=storage.key(i)
      if(key?.startsWith(prefix+keyPrefix)) keys.add(key.slice(prefix.length))
    }
  } catch { /* Inaccessible storage still has an in-memory view. */ }
  for(const [key,entry] of cache) if(entry.raw!==null&&key.startsWith(keyPrefix)) keys.add(key)
  return [...keys]
}

export function subscribeStored(key,fn) {
  if(!listening&&typeof window!=='undefined') {
    window.addEventListener('storage',onStorage)
    listening=true
  }
  if(!listeners.has(key)) listeners.set(key,new Set())
  const set=listeners.get(key)
  set.add(fn)
  return ()=>{
    set.delete(fn)
    if(!set.size) listeners.delete(key)
    if(listening&&!listeners.size) {
      window.removeEventListener('storage',onStorage)
      listening=false
      // Other tabs may write while no overlay is mounted.
      for(const [k,entry] of cache) if(!entry.memoryOnly) cache.delete(k)
    }
  }
}

export function useStored(key,fallback) {
  const subscribe=useCallback(fn=>subscribeStored(key,fn),[key])
  const snapshot=()=>getStored(key,undefined)
  const value=React.useSyncExternalStore(subscribe,snapshot,snapshot)
  React.useEffect(()=>{
    if(!isHistoryKey(key)||!value)return
    // Persist migrations even without fresh readings or a change in row count.
    const entry=cache.get(key)
    if(entry?.value!==value)return
    const entries=compactHistoryEntries(value.entries,Date.now(),value.retentionDays===null)
    if(entry.legacy||entries.length!==value.entries.length||entries.some((e,i)=>e!==value.entries[i]))
      setStored(key,{...value,entries})
  },[key,value])
  return value===undefined?fallback:value
}
