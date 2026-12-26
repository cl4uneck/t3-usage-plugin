import React,{useCallback} from 'react'

const prefix='t3-usage-monitor:'
const cache=new Map()
const listeners=new Map()
let listening=false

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
        entry={raw,value:raw===null?undefined:JSON.parse(raw)}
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
  const raw=JSON.stringify(value)
  if(raw===undefined||cache.get(key)?.raw===raw) return
  const entry={raw,value}
  try { window.localStorage.setItem(prefix+key,raw) }
  catch { entry.memoryOnly=true }
  cache.set(key,entry)
  notify(key)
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
  return value===undefined?fallback:value
}
