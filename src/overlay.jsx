import React,{memo,useState,useMemo,useEffect,useRef} from 'react'
import {Monitor} from './Monitor.jsx'
import {useProfilePrefs,detectCapabilities,buildUsageInput,adaptUsageView,useClock,useTracking,useHostLang,useHostTheme,
  useUpdateCheck,isT3VersionMismatch,useRefreshAction} from './host'
import {getStored,setStored,revertStoredCache,useStored,useStorageHealth,getStorageHealth,clearStorageHealth} from './storage.js'
import {createHistoryStore,historyStorageKey,mergeHistoryBuckets,normalizeHistoryStore,pruneHistory,restoreHistoryJson} from './historyStore.js'
import {detectPopoutSupport} from './popout.jsx'
import {APP_VERSION} from './version.js'

function HistoryJournal({environmentId,retentionDays,history,now,children}) {
  const key=historyStorageKey(environmentId)
  const stored=useStored(key,null)
  // Heal journals written by v0.9.0/v0.9.1: shifting sub-hour readings, duplicates and private labels.
  const {base,healed}=useMemo(()=>{
    const empty=createHistoryStore({environmentId,retentionDays})
    const valid=stored?.schema===empty.schema&&stored.environmentId===empty.environmentId&&Array.isArray(stored.entries)
      &&stored.entries.every(entry=>entry?.environmentId===empty.environmentId)
    const fixed=valid?normalizeHistoryStore(stored):empty
    return {base:fixed,healed:valid&&fixed!==stored}
  },[stored,environmentId,retentionDays])
  const buckets=history.summary.buckets
  // Some host hooks rebuild the same view on every render. Only timestamp new readings.
  const last=useRef(null)
  const revision=JSON.stringify(buckets)
  const incoming=buckets.length>0&&last.current!==revision
  const historyStore=useMemo(()=>incoming?mergeHistoryBuckets(base,buckets,{observedAt:now,retentionDays})
    :pruneHistory(base,now,retentionDays),[base,now,retentionDays,incoming,buckets])
  useEffect(()=>{
    last.current=revision
    if(incoming||healed||base.retentionDays!==retentionDays||historyStore.entries.length!==base.entries.length)
      setStored(key,historyStore)
  },[key,revision,incoming,healed,base,historyStore,retentionDays])
  function onRestoreJson(raw) {
    // File reads are asynchronous. Merge against the latest data, including other tabs' writes.
    const previous=getStored(key,historyStore,true)
    const restored=restoreHistoryJson(previous,raw,{retentionDays})
    if(!restored.ok)return false
    const before=getStorageHealth().writeErrors
    setStored(key,restored.store)
    if(getStorageHealth().writeErrors===before)return true
    // Revert in-memory cache without retrying a failing localStorage write.
    revertStoredCache(key,previous)
    return false
  }
  return children({history,historyStore,onRestoreJson})
}

function SubscribedHistory({useUsageView,...props}) {
  // The request only changes with the range or the hour, so repeated renders and range switches
  // ask T3 for identical windows and never mint new bucket boundaries.
  const hour=Math.floor((props.now??Date.now())/3600000)
  const input=useMemo(()=>buildUsageInput(props.range,props.now),[props.range,hour])
  const view=useUsageView(input)
  const history=useMemo(()=>adaptUsageView(view,props.environmentId),[view,props.environmentId])
  return <HistoryJournal {...props} history={history}/>
}

// Mounted once inside the active tab boundary, including while a second window is open.
function HistorySource(props) {
  return typeof props.useUsageView==='function'?<SubscribedHistory {...props}/>:
    <HistoryJournal {...props} history={adaptUsageView(null,props.environmentId)}/>
}

const Live=memo(function Live({environmentId,providersByEnvironment,providers,model,providerInstanceId,
  childrenCount,lineageAgents,usedTokens,maxTokens,usedPercentage,useUsageView,builtForT3Version,runningT3Version,currentVersion,
  onRefreshUsage,runEvents,activeAccountId,compatibleModels}) {
  const [range,setRange]=useState('24h')
  const [prefs,setPrefs]=useProfilePrefs()
  const now=useClock(prefs.pollIntervalMs)
  const {rows:tracked,sourceScope,observedNow,removeAccount}=useTracking(environmentId,providersByEnvironment,providers,now)
  const {refresh,refreshing,canRefresh,refreshError}=useRefreshAction(onRefreshUsage)
  const storageHealth=useStorageHealth()
  const hostLang=useHostLang()
  const lang=prefs.lang==='auto'?hostLang:prefs.lang
  const theme=useHostTheme()
  const updateInfo=useUpdateCheck({enabled:prefs.checkUpdates,currentVersion,now,dismissedUpdate:prefs.dismissedUpdate})
  const mismatch=isT3VersionMismatch(builtForT3Version,runningT3Version)
  const t3UpdateInfo=mismatch?.running===prefs.dismissedT3Update?null:mismatch
  const capabilities=detectCapabilities({hasProvidersMap:typeof providersByEnvironment?.get==='function',
    hasUsageView:typeof useUsageView==='function',hasRefreshRpc:canRefresh,
    hasSecondaryWindow:prefs.enableSecondaryWindow&&detectPopoutSupport().supported,builtForT3Version,runningT3Version})
  const data={tracked,sourceScope,model,compatibleModels,providerInstanceId,childrenCount,lineageAgents,context:{usedTokens,maxTokens,usedPercentage}}
  return <div className={'t3-monitor tm-overlay tm-size-'+prefs.size+' tm-'+theme}>
    <Monitor inHost now={observedNow} HistorySource={HistorySource} onRefresh={refresh}
      onRemoveAccount={removeAccount} onClearStorageHealth={clearStorageHealth}
      {...{refreshing,canRefresh,refreshError,storageHealth,runEvents,activeAccountId,
        data,environmentId,useUsageView,range,setRange,prefs,setPrefs,lang,theme,updateInfo,t3UpdateInfo,currentVersion,capabilities}}/>
  </div>
})

// Forward only monitor inputs so streaming chat state cannot invalidate Live.
export function UsageMonitorOverlay({
  environmentId,
  providerInstanceId=null,
  activeAccountId=providerInstanceId,
  model=null,
  compatibleModels=null,
  embedded=false,
  childrenCount=null,
  lineageAgents=null,
  contextWindow=null,
  providersByEnvironment=null,
  providers=null,
  useUsageView=null,
  onRefreshUsage=null,
  runEvents=null,
  builtForT3Version=null,
  runningT3Version=null,
  currentVersion=APP_VERSION,
}) {
  if(embedded) return null
  return <Live key={environmentId}
    {...{environmentId,providerInstanceId,activeAccountId,model,compatibleModels,childrenCount,lineageAgents,providersByEnvironment,providers,
      useUsageView,onRefreshUsage,runEvents,builtForT3Version,runningT3Version,currentVersion}}
    usedTokens={contextWindow?.usedTokens??contextWindow?.tokensUsed}
    maxTokens={contextWindow?.maxTokens??contextWindow?.contextWindow??contextWindow?.totalTokens}
    usedPercentage={contextWindow?.usedPercentage}/>
}

export default UsageMonitorOverlay
