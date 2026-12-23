import React,{memo,useMemo,useEffect,useState,useRef,useCallback} from 'react'
import {History} from './History.jsx'
import {track} from './tracking.js'
import {canonicalDriver} from './model.js'
import {normalizeLang} from './i18n.js'
import {checkForUpdates,shouldCheckUpdates,isUpdateDismissed,compareVersions} from './updates.js'

const empty=[]
const getHost=()=>typeof host!=='undefined'?host:null
// Bind optional hooks once for the lifetime of this extension.
const extensionHost=getHost()
const storage=extensionHost?.storage, t3=extensionHost?.t3, agent=extensionHost?.agent
const providersAtom=t3?.atoms?.environments?.providersByEnvironmentAtom
const useStored=typeof storage?.use==='function'?storage.use.bind(storage):(_key,fallback)=>fallback
const useProviders=providersAtom&&typeof t3?.useAtom==='function'?t3.useAtom.bind(t3,providersAtom):()=>null
const useUsage=typeof agent?.useUsage==='function'?agent.useUsage.bind(agent):()=>({status:'unavailable'})

export const DEFAULT_PREFS={
  hiddenDrivers:[],
  lang:'en',
  size:'md',
  opacity:100,
  position:null,
  pollIntervalMs:30000,
  checkUpdates:true,
  dismissedUpdate:null,
  showUsed:false
}

const clamp=(v,lo,hi,def)=>typeof v==='number'&&Number.isFinite(v)?Math.min(hi,Math.max(lo,v)):def

export function normalizePrefs(raw) {
  const r=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{}
  const pos=r.position
  const num=v=>typeof v==='number'&&Number.isFinite(v)
  return {
    lang:['en','ru','zh','auto'].includes(r.lang)?r.lang:'en',
    hiddenDrivers:Array.isArray(r.hiddenDrivers)?[...new Set(r.hiddenDrivers.filter(x=>typeof x==='string').map(canonicalDriver))]:[],
    size:['sm','md','lg'].includes(r.size)?r.size:'md',
    opacity:Math.round(clamp(r.opacity,50,100,100)),
    position:pos&&typeof pos==='object'&&num(pos.x)&&num(pos.y)?{x:Math.round(pos.x),y:Math.round(pos.y)}:null,
    pollIntervalMs:clamp(r.pollIntervalMs,15000,300000,30000),
    checkUpdates:typeof r.checkUpdates==='boolean'?r.checkUpdates:true,
    dismissedUpdate:typeof r.dismissedUpdate==='string'&&r.dismissedUpdate?r.dismissedUpdate:null,
    showUsed:typeof r.showUsed==='boolean'?r.showUsed:false
  }
}

export function useProfilePrefs() {
  const [local,setLocal]=useState(DEFAULT_PREFS)
  const stored=useStored('prefs-v2',null)
  const legacyUsed=useStored('showUsed',local.showUsed)
  const prefs=normalizePrefs(stored??{...local,showUsed:!!legacyUsed})
  const prefsRef=useRef(prefs)
  prefsRef.current=prefs
  const setPrefs=useCallback(patch=>{
    const cur=prefsRef.current
    const next=normalizePrefs({...cur,...(typeof patch==='function'?patch(cur):patch)})
    prefsRef.current=next
    setLocal(next)
    try {
      if(typeof storage?.set==='function') {
        Promise.resolve(storage.set('prefs-v2',next)).catch(()=>console.warn('T3 Usage Monitor: prefs unavailable'))
        if(next.showUsed!==cur.showUsed) Promise.resolve(storage.set('showUsed',next.showUsed)).catch(()=>{})
      }
    } catch { console.warn('T3 Usage Monitor: prefs unavailable') }
  },[])
  return [prefs,setPrefs]
}

export function detectCapabilities(h=getHost()) {
  return {
    hasStorage:typeof h?.storage?.use==='function'&&typeof h?.storage?.set==='function',
    hasAgentUsage:typeof h?.agent?.useUsage==='function',
    hasInternalsAtom:typeof h?.t3?.useAtom==='function'&&!!h?.t3?.atoms?.environments?.providersByEnvironmentAtom,
    hasOpenSettings:typeof h?.openSettings==='function',
    hasLang:typeof h?.lang==='function',
    hasSecondaryWindow:false
  }
}

function readLang() {
  const attr=typeof document!=='undefined'?document.documentElement?.lang:''
  if(attr) return normalizeLang(attr)
  let v
  try { const h=getHost(); if(typeof h?.lang==='function') v=h.lang() } catch { v=undefined }
  return normalizeLang(v)
}

export function useHostLang() {
  const [lang,setLang]=useState(readLang)
  useEffect(()=>{
    if(typeof document==='undefined'||typeof MutationObserver==='undefined') return
    const sync=()=>setLang(readLang())
    const mo=new MutationObserver(sync)
    mo.observe(document.documentElement,{attributes:true,attributeFilter:['lang']})
    sync()
    return ()=>mo.disconnect()
  },[])
  return lang
}

function readTheme() {
  const el=typeof document!=='undefined'?document.documentElement:null
  if(!el) return 'dark'
  if(el.classList?.contains('dark')) return 'dark'
  if(el.classList?.contains('light')) return 'light'
  const t=el.dataset?.theme
  if(t==='light'||t==='dark') return t
  const cs=el.style?.colorScheme
  if(cs==='light'||cs==='dark') return cs
  return 'dark'
}

export function useHostTheme() {
  const [theme,setTheme]=useState(readTheme)
  useEffect(()=>{
    if(typeof document==='undefined'||typeof MutationObserver==='undefined') return
    const sync=()=>setTheme(readTheme())
    const mo=new MutationObserver(sync)
    mo.observe(document.documentElement,{attributes:true,attributeFilter:['class','data-theme','style']})
    sync()
    return ()=>mo.disconnect()
  },[])
  return theme
}

export function useClock(intervalMs=30000) {
  const ms=clamp(intervalMs,15000,300000,30000)
  const [now,tick]=useState(Date.now)
  useEffect(()=>{
    let timer
    const sync=()=>{
      clearInterval(timer)
      timer=undefined
      if(document.hidden) return
      tick(Date.now())
      timer=setInterval(()=>tick(Date.now()),ms)
    }
    document.addEventListener('visibilitychange',sync)
    sync()
    return ()=>{
      clearInterval(timer)
      document.removeEventListener('visibilitychange',sync)
    }
  },[ms])
  return now
}

export function useTracking(environmentId,fallback,now) {
  const byEnv=useProviders()
  const fromAtom=byEnv?.get?.(environmentId)
  const atomOk=Array.isArray(fromAtom)
  const previous=useStored('tracking-v1-'+environmentId,empty)
  const providers=atomOk?fromAtom:Array.isArray(fallback)&&fallback.length===0&&Array.isArray(previous)&&previous.length>0?null:fallback
  const sourceScope=atomOk?'atom':Array.isArray(fallback)?'chat-fallback':'unavailable'
  const key='tracking-v1-'+environmentId
  const {result,observedNow}=useMemo(()=>{
    const observedNow=Math.max(now,Date.now())
    return {result:track(previous,providers,observedNow),observedNow}
  },[previous,providers,now])
  useEffect(()=>{
    if(environmentId&&Array.isArray(providers)&&typeof storage?.set==='function'&&JSON.stringify(previous)!==JSON.stringify(result.cache))
      Promise.resolve().then(()=>storage.set(key,result.cache)).catch(()=>console.warn('T3 Usage Monitor: snapshot unavailable'))
  },[key,previous,result,environmentId,providers])
  return {rows:result.rows,sourceScope,observedNow}
}

const updateKey='update-check-v1'
let inflightPromise=null, activeAbort=null, activeGeneration=0, disposed=false
let lastUpdate=null

if(typeof extensionHost?.onDispose==='function') extensionHost.onDispose(()=>{
  disposed=true
  activeAbort?.abort()
  inflightPromise=null
})

function requestUpdate(currentVersion,now) {
  if(inflightPromise) return inflightPromise
  if(disposed||typeof globalThis.fetch!=='function'||!shouldCheckUpdates(lastUpdate,now)) return
  const gen=++activeGeneration
  activeAbort=typeof AbortController==='function'?new AbortController():null
  const controller=activeAbort
  const signal=controller?.signal
  let timedOut=false, timeout
  const expiry=new Promise(resolve=>{timeout=setTimeout(()=>{timedOut=true;controller?.abort();resolve({status:'error',checkedAt:now,latest:null})},15000)})
  const request=globalThis.fetch.bind(globalThis)
  const fetchImpl=signal?(url,options)=>request(url,{...options,signal}):request
  const active=()=>!disposed&&gen===activeGeneration&&(!signal?.aborted||timedOut)
  inflightPromise=Promise.resolve().then(async()=>{
    if(!active()) return
    const res=await Promise.race([checkForUpdates({currentVersion,now,fetchImpl}),expiry])
    if(!active()) return
    // Keep a synchronous storage read and the guarded write in the same turn.
    let stored=typeof storage?.get==='function'?storage.get(updateKey,null):null
    if(typeof stored?.then==='function') stored=await stored
    if(!active()) return
    for(const current of [stored,lastUpdate]) {
      if(current?.checkedAt<=now+5*60000&&(current?.checkedAt>res.checkedAt||
        (current?.checkedAt===res.checkedAt&&current.status==='ok'&&res.status==='error'))) return
    }
    lastUpdate=res
    if(typeof storage?.set==='function') await storage.set(updateKey,res)
  }).catch(()=>{}).finally(()=>{
    clearTimeout(timeout)
    if(gen===activeGeneration) {
      activeAbort=null
      inflightPromise=null
    }
  })
  return inflightPromise
}

export function useUpdateCheck({enabled,currentVersion,now,dismissedUpdate}={}) {
  const cache=useStored(updateKey,null)
  useEffect(()=>{
    if(!enabled) { activeGeneration++; activeAbort?.abort(); activeAbort=null; inflightPromise=null; return }
    if(Number.isFinite(cache?.checkedAt)&&cache.checkedAt<=now+5*60000&&(!lastUpdate||lastUpdate.checkedAt>now+5*60000||cache.checkedAt>=lastUpdate.checkedAt)) lastUpdate=cache
    if(shouldCheckUpdates(cache,now)) requestUpdate(currentVersion,now)
  },[enabled,cache,now,currentVersion])
  return enabled&&Number.isFinite(cache?.checkedAt)&&cache.checkedAt<=now+5*60000&&cache?.latest&&!isUpdateDismissed(cache.latest,dismissedUpdate)&&compareVersions(cache.latest.version,currentVersion)===1?cache.latest:null
}

export const LiveHistory=memo(function LiveHistory({range,driver,lang,hiddenDrivers}) {
  const history=useUsage(range)
  return <History history={history} range={range} driver={driver} lang={lang} hiddenDrivers={hiddenDrivers}/>
})

export function openExtensionSettings() {
  try {
    const h=getHost()
    if(typeof h?.openSettings==='function') { h.openSettings(); return true }
  } catch {}
  return false
}
