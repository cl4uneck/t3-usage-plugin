import React,{memo,useMemo,useEffect,useState,useCallback,useRef} from 'react'
import {History} from './History.jsx'
import {DEFAULT_RETENTION_DAYS,normalizeRetentionDays} from './historyStore.js'
import {track,removeProfileSnapshot} from './tracking.js'
import {canonicalDriver} from './model.js'
import {normalizeLang} from './i18n.js'
import {checkForUpdates,shouldCheckUpdates,isUpdateDismissed,compareVersions,compareT3Versions} from './updates.js'
import {getStored,setStored,useStored,hasStorage,normalizeAlerts,normalizeCompanion} from './storage.js'

const empty=[]
const installBase='https://raw.githubusercontent.com/cl4uneck/t3-usage-plugin/main/'
export const UPDATE_COMMANDS={
  powershell:'irm '+installBase+'install.ps1 | iex',
  bash:'curl -fsSL '+installBase+'install.sh | bash'
}
export const RELEASES_PAGE_URL='https://github.com/cl4uneck/t3-usage-plugin/releases'

export const DEFAULT_PREFS={
  hiddenDrivers:[],
  lang:'en',
  size:'md',
  opacity:100,
  position:null,
  pollIntervalMs:30000,
  checkUpdates:true,
  dismissedUpdate:null,
  dismissedT3Update:null,
  showUsed:false,
  hiddenAccounts:[],hiddenGroups:[],favoriteAccounts:[],
  colorThresholds:{warn:25,danger:10},historyRetentionDays:DEFAULT_RETENTION_DAYS,gridPreset:'default',
  widgetLayout:null,enableSecondaryWindow:false,
  alerts:normalizeAlerts(),companion:normalizeCompanion()
}

const clamp=(v,lo,hi,def)=>typeof v==='number'&&Number.isFinite(v)?Math.min(hi,Math.max(lo,v)):def

export function normalizePrefs(raw) {
  const r=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{}
  const pos=r.position
  const num=v=>typeof v==='number'&&Number.isFinite(v)
  const strings=v=>Array.isArray(v)?[...new Set(v.filter(x=>typeof x==='string'))]:[]
  const thresholds=r.colorThresholds
  const colorThresholds=num(thresholds?.danger)&&num(thresholds?.warn)&&thresholds.danger>=1&&thresholds.danger<thresholds.warn&&thresholds.warn<=95?{danger:thresholds.danger,warn:thresholds.warn}:{warn:25,danger:10}
  const widgetLayout=Array.isArray(r.widgetLayout)?r.widgetLayout.filter(x=>x&&typeof x.id==='string'&&typeof x.visible==='boolean'&&['sm','md','lg'].includes(x.size)&&num(x.order)).map(({id,visible,size,order})=>({id,visible,size,order})):null
  return {
    lang:['en','ru','zh','auto'].includes(r.lang)?r.lang:'en',
    hiddenDrivers:Array.isArray(r.hiddenDrivers)?[...new Set(r.hiddenDrivers.filter(x=>typeof x==='string').map(canonicalDriver))]:[],
    size:['sm','md','lg'].includes(r.size)?r.size:'md',
    opacity:Math.round(clamp(r.opacity,50,100,100)),
    position:pos&&typeof pos==='object'&&num(pos.x)&&num(pos.y)?{x:Math.round(pos.x),y:Math.round(pos.y)}:null,
    pollIntervalMs:clamp(r.pollIntervalMs,15000,300000,30000),
    checkUpdates:typeof r.checkUpdates==='boolean'?r.checkUpdates:true,
    dismissedUpdate:typeof r.dismissedUpdate==='string'&&r.dismissedUpdate?r.dismissedUpdate:null,
    dismissedT3Update:typeof r.dismissedT3Update==='string'&&r.dismissedT3Update?r.dismissedT3Update:null,
    showUsed:typeof r.showUsed==='boolean'?r.showUsed:false,
    hiddenAccounts:strings(r.hiddenAccounts),hiddenGroups:strings(r.hiddenGroups),favoriteAccounts:strings(r.favoriteAccounts),
    colorThresholds,historyRetentionDays:normalizeRetentionDays(r.historyRetentionDays),
    gridPreset:['default','compact','all-accounts','spending'].includes(r.gridPreset)?r.gridPreset:'default',
    widgetLayout,enableSecondaryWindow:r.enableSecondaryWindow===true,
    alerts:normalizeAlerts(r.alerts),companion:normalizeCompanion(r.companion)
  }
}

export function useProfilePrefs() {
  const stored=useStored('prefs-v2',DEFAULT_PREFS)
  const prefs=useMemo(()=>normalizePrefs(stored),[stored])
  const setPrefs=useCallback(patch=>{
    const cur=normalizePrefs(getStored('prefs-v2',DEFAULT_PREFS))
    setStored('prefs-v2',normalizePrefs({...cur,...(typeof patch==='function'?patch(cur):patch)}))
  },[])
  return [prefs,setPrefs]
}

export function detectCapabilities({hasProvidersMap,hasUsageView,hasRefreshRpc=false,hasSecondaryWindow=false,builtForT3Version=null,runningT3Version=null}={}) {
  return {
    mode:'custom-frontend',hasStorage:hasStorage(),hasUsageHistory:!!hasUsageView,
    hasProvidersMap:!!hasProvidersMap,hasSecondaryWindow:!!hasSecondaryWindow,builtForT3Version,runningT3Version,
    ...(hasRefreshRpc?{hasRefreshRpc:true}:{})
  }
}

function readLang() {
  return normalizeLang(globalThis.document?.documentElement?.lang||globalThis.navigator?.language)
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

function backgroundIsLight(element) {
  if(!element) return null
  const color=getComputedStyle(element).backgroundColor
  const match=color.match(/^rgba?\(\s*([\d.]+)[, ]+\s*([\d.]+)[, ]+\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?/)
  if(!match||match[4]!==undefined&&Number(match[4])<0.9) return null
  const channels=match.slice(1,4).map(value=>{const c=Number(value)/255;return c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4})
  return channels[0]*0.2126+channels[1]*0.7152+channels[2]*0.0722>0.5
}

function readTheme() {
  const el=typeof document!=='undefined'?document.documentElement:null
  if(!el) return 'dark'
  if(el.classList.contains('dark')) return 'dark'
  if(el.classList.contains('light')) return 'light'
  const theme=el.dataset.theme
  if(theme==='light'||theme==='dark') return theme
  const inline=el.style.colorScheme.trim().split(/\s+/)[0]
  if(inline==='light'||inline==='dark') return inline
  const scheme=getComputedStyle(el).colorScheme.trim()
  if(scheme==='light'||scheme==='dark') return scheme
  const background=backgroundIsLight(el)??backgroundIsLight(document.body)
  if(background!==null) return background?'light':'dark'
  if(typeof window.matchMedia==='function') return window.matchMedia('(prefers-color-scheme: light)').matches?'light':'dark'
  return 'dark'
}

export function useHostTheme() {
  const [theme,setTheme]=useState(readTheme)
  useEffect(()=>{
    if(typeof document==='undefined') return
    const sync=()=>setTheme(readTheme())
    const mo=typeof MutationObserver!=='undefined'?new MutationObserver(sync):null
    mo?.observe(document.documentElement,{attributes:true,attributeFilter:['class','data-theme','data-theme-id','style']})
    if(document.body) mo?.observe(document.body,{attributes:true,attributeFilter:['class','data-theme','style']})
    const media=window.matchMedia?.('(prefers-color-scheme: light)')
    if(media?.addEventListener) media.addEventListener('change',sync)
    else media?.addListener?.(sync)
    sync()
    return ()=>{mo?.disconnect();if(media?.removeEventListener)media.removeEventListener('change',sync);else media?.removeListener?.(sync)}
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

export function useTracking(environmentId,providersByEnvironment,fallbackProviders,now) {
  const mapped=providersByEnvironment?.get?.(environmentId)
  const key='tracking-v2-'+environmentId
  const stored=useStored(key,undefined)
  const legacy=useStored('tracking-v1-'+environmentId,empty)
  const previous=stored===undefined?legacy:stored
  // A transient empty chat fallback does not mean a provider was removed.
  const fallback=Array.isArray(fallbackProviders)&&!fallbackProviders.length&&(Array.isArray(previous)?previous.length:previous?.snapshots?.length)?null:fallbackProviders
  const providers=Array.isArray(mapped)?mapped:fallback
  const sourceScope=Array.isArray(mapped)?'environment':Array.isArray(fallback)?'chat-fallback':'unavailable'
  const {result,observedNow}=useMemo(()=>{
    const observedNow=Math.max(now,Date.now())
    return {result:track(previous,providers,observedNow,{environmentId}),observedNow}
  },[previous,providers,now,environmentId])
  useEffect(()=>{
    if(environmentId&&((stored===undefined&&Array.isArray(legacy))||(Array.isArray(providers)&&JSON.stringify(previous)!==JSON.stringify(result.cache))))
      setStored(key,result.cache)
  },[key,previous,result,environmentId,providers,stored,legacy])
  const removeAccount=useCallback((driver,id)=>{
    if(!environmentId) return
    const current=getStored(key,undefined)??getStored('tracking-v1-'+environmentId,empty)
    setStored(key,removeProfileSnapshot(current,driver,id))
  },[key,environmentId])
  return {rows:result.rows,sourceScope,observedNow,removeAccount}
}

export function useRefreshAction(onRefreshUsage) {
  const [refreshing,setRefreshing]=useState(false)
  const [lastRefreshAt,setLastRefreshAt]=useState(null)
  const [refreshError,setRefreshError]=useState(null)
  const active=useRef(false)
  const refresh=useCallback(async()=>{
    if(active.current||typeof onRefreshUsage!=='function') return
    active.current=true
    setRefreshing(true)
    setRefreshError(null)
    try { await onRefreshUsage(); setLastRefreshAt(Date.now()) }
    catch(error) { setRefreshError(error) }
    finally { active.current=false; setRefreshing(false) }
  },[onRefreshUsage])
  return {refreshing,lastRefreshAt,refreshError,canRefresh:typeof onRefreshUsage==='function',refresh}
}

const updateKey='update-check-v1'
let active=null, consumers=0

function cancelUpdate() {
  const request=active
  active=null
  request?.cancel()
}

function requestUpdate(currentVersion,now) {
  if(active) return
  const controller=new AbortController()
  let timer,finish
  const expiry=new Promise(resolve=>{
    finish=resolve
    timer=setTimeout(()=>{
      controller.abort()
      resolve({status:'error',checkedAt:now,latest:null})
    },15000)
  })
  const request={cancel(){clearTimeout(timer);controller.abort();finish(null)}}
  active=request
  Promise.race([checkForUpdates({currentVersion,now,signal:controller.signal}),expiry]).then(result=>{
    if(active!==request||!result) return
    // Read through the cache in case a newer write in another tab is still queued.
    const stored=getStored(updateKey,null,true)
    if(Number.isFinite(stored?.checkedAt)&&stored.checkedAt<=now+5*60000&&
      (stored.checkedAt>result.checkedAt||
       (stored.checkedAt===result.checkedAt&&stored.status==='ok'&&result.status==='error'))) return
    setStored(updateKey,result)
  }).finally(()=>{
    clearTimeout(timer)
    if(active===request) active=null
  })
}

export function useUpdateCheck({enabled,currentVersion,now,dismissedUpdate}={}) {
  const cache=useStored(updateKey,null)
  useEffect(()=>{
    if(!enabled) {cancelUpdate();return}
    consumers++
    return ()=>{
      consumers--
      // Share the request across synchronous chat changes and Strict Mode remounts.
      queueMicrotask(()=>{if(!consumers) cancelUpdate()})
    }
  },[enabled])
  useEffect(()=>{
    if(enabled&&shouldCheckUpdates(cache,now)) requestUpdate(currentVersion,now)
  },[enabled,cache,now,currentVersion])
  return enabled&&Number.isFinite(cache?.checkedAt)&&cache.checkedAt<=now+5*60000&&cache?.latest&&
    !isUpdateDismissed(cache.latest,dismissedUpdate)&&compareVersions(cache.latest.version,currentVersion)===1?cache.latest:null
}

export function isT3VersionMismatch(builtForT3Version,runningT3Version) {
  // Any valid, unequal pair is a mismatch: the monitor was built against a different T3 than the one running.
  const cmp=compareT3Versions(runningT3Version,builtForT3Version)
  if(cmp===null||cmp===0) return null
  const clean=v=>v.trim().replace(/^v/,'')
  return {builtFor:clean(builtForT3Version),running:clean(runningT3Version)}
}

const HOUR=3600000
// All combines the latest year of live daily readings with the older local archive.
const CALENDAR_DAYS={day:1,week:7,month:30,'7d':7,'30d':30,'90d':90,'365d':365,all:365}

// Requests must be a pure function of the range and the current hour or day. Sliding sub-hour
// instants make T3 return brand-new buckets on every call, which the journal would then add up.
// Only the rolling 24h view needs instants, and they are snapped to exact UTC hours. Every
// calendar range asks for whole days, which always cover queryHistory's own first day.
export function buildUsageInput(range,now=Date.now()) {
  const timeZone=Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC'
  const format=new Intl.DateTimeFormat('sv-SE',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'})
  if(range==='24h') {
    // The window ends at the next hour boundary so the hour in progress is included.
    const until=Math.floor(now/HOUR)*HOUR+HOUR,since=until-24*HOUR
    return {
      sinceDay:format.format(since),untilDay:format.format(now),timeZone,resolution:'hour',
      sinceTime:new Date(since).toISOString(),untilTime:new Date(until).toISOString(),
      provisional:true,maxStaleMs:300000
    }
  }
  const today=new Date(now)
  // A month never needs fewer days than have passed since its first (31 days on the 31st).
  const days=range==='month'?Math.max(CALENDAR_DAYS.month,Number(format.format(now).slice(8))):CALENDAR_DAYS[range]??1
  const since=new Date(now)
  since.setDate(today.getDate()-days+1)
  return {
    sinceDay:format.format(since),untilDay:format.format(today),timeZone,resolution:'day',
    provisional:true,maxStaleMs:300000
  }
}

// Reasoning tokens are already included in output by T3.
function historyBucket(bucket) {
  const {totals}=bucket
  if(!totals) return bucket
  return {...bucket,uncachedInput:totals.uncachedInputTokens,cacheRead:totals.cachedInputTokens,
    cacheWrite:totals.cacheCreationTokens,output:totals.outputTokens,
    unpriced:bucket.costSource==='unpriced'||bucket.unpriced===true}
}

// T3 may expose the same transcript directory through multiple environments.
function bucketIdentity(summary,bucket) {
  const {provider,sourcePath,day,hourStart,model}=bucket
  const sources=summary.sources?.filter(s=>s.fingerprint?.provider===provider)
  const source=sourcePath?sources?.find(s=>s.fingerprint.resolvedHomePath===sourcePath)
    :sources?.length===1?sources[0]:null
  const fp=source?.fingerprint
  if(!fp) return JSON.stringify(bucket)
  const id=fp.physicalSourceId??[fp.hostId,fp.resolvedHomePath,fp.volumeId]
  return JSON.stringify([id,provider,day,hourStart,model])
}

export function adaptUsageView(view,environmentId) {
  const environments=Array.isArray(view?.environments)?view.environments:[]
  const scoped=typeof environmentId==='string'&&environmentId!==''&&environmentId!=='all'
  const candidates=Array.isArray(view?.environments)?environments:view?[view]:[]
  const connected=candidates.filter(e=>e.isConnected!==false)
  const match=scoped?connected.find(e=>e.environmentId===environmentId||(!Array.isArray(view?.environments)&&e.environmentId===undefined)):null
  if(scoped&&!match) return {status:view?.isPending?'loading':'unavailable',summary:{buckets:[]}}
  const selected=match?[match]:connected
  const readable=selected.filter(e=>e.canReadDiagnostics!==false)
  const summaries=readable.map(e=>e.summary).filter(s=>Array.isArray(s?.buckets))
  const blocked=!view||view.canReadDiagnostics===false||(selected.length>0&&!readable.length)
  if(blocked) return {status:'unavailable',summary:{buckets:[]}}
  const buckets=[]
  const seen=new Set()
  summaries.sort((a,b)=>(Date.parse(b.readAt)||0)-(Date.parse(a.readAt)||0))
  for(const summary of summaries) {
    for(const bucket of summary.buckets) {
      if(summaries.length>1) {
        const key=bucketIdentity(summary,bucket)
        if(seen.has(key)) continue
        seen.add(key)
      }
      buckets.push(historyBucket(bucket))
    }
  }
  const pending=view.isPending||match?.isPending
  const status=pending&&!buckets.length?'loading':summaries.length?'ready':'unavailable'
  return {status,summary:{buckets}}
}

function SubscribedHistory({environmentId,useUsageView,...props}) {
  const input=useMemo(()=>buildUsageInput(props.range),[props.range,Math.floor(Date.now()/HOUR)])
  const view=useUsageView(input)
  return <History {...props} history={adaptUsageView(view,environmentId)}/>
}

export const LiveHistory=memo(function LiveHistory({range,driver,lang,hiddenDrivers,environmentId,useUsageView}) {
  const props={range,driver,lang,hiddenDrivers}
  return typeof useUsageView==='function'
    ?<SubscribedHistory {...props} environmentId={environmentId} useUsageView={useUsageView}/>
    :<History {...props} history={adaptUsageView(null,environmentId)}/>
})
