import React,{memo,useState} from 'react'
import {Monitor} from './Monitor.jsx'
import {useProfilePrefs,detectCapabilities,LiveHistory,useClock,useTracking,useHostLang,useHostTheme,
  useUpdateCheck,isT3VersionMismatch} from './host'

const Live=memo(function Live({environmentId,providersByEnvironment,providers,model,providerInstanceId,
  childrenCount,usedTokens,maxTokens,usedPercentage,useUsageView,builtForT3Version,runningT3Version,currentVersion}) {
  const [range,setRange]=useState('24h')
  const [prefs,setPrefs]=useProfilePrefs()
  const now=useClock(prefs.pollIntervalMs)
  const {rows:tracked,sourceScope,observedNow}=useTracking(environmentId,providersByEnvironment,providers,now)
  const hostLang=useHostLang()
  const lang=prefs.lang==='auto'?hostLang:prefs.lang
  const theme=useHostTheme()
  const updateInfo=useUpdateCheck({enabled:prefs.checkUpdates,currentVersion,now,dismissedUpdate:prefs.dismissedUpdate})
  const mismatch=isT3VersionMismatch(builtForT3Version,runningT3Version)
  const t3UpdateInfo=mismatch?.running===prefs.dismissedT3Update?null:mismatch
  const capabilities=detectCapabilities({hasProvidersMap:typeof providersByEnvironment?.get==='function',
    hasUsageView:typeof useUsageView==='function',builtForT3Version,runningT3Version})
  const data={tracked,sourceScope,model,providerInstanceId,childrenCount,context:{usedTokens,maxTokens,usedPercentage}}
  return <div className={'t3-monitor tm-overlay tm-size-'+prefs.size+' tm-'+theme}>
    <Monitor inHost={true} now={observedNow} HistoryView={LiveHistory}
      {...{data,environmentId,useUsageView,range,setRange,prefs,setPrefs,lang,theme,updateInfo,t3UpdateInfo,currentVersion,capabilities}}/>
  </div>
})

// Forward only monitor inputs so streaming chat state cannot invalidate Live.
export function UsageMonitorOverlay({
  environmentId,
  providerInstanceId=null,
  model=null,
  embedded=false,
  poppedOut=false,
  childrenCount=null,
  contextWindow=null,
  providersByEnvironment=null,
  providers=null,
  useUsageView=null,
  builtForT3Version=null,
  runningT3Version=null,
  currentVersion='0.3.0',
}) {
  if(embedded) return null
  return <Live key={environmentId}
    {...{environmentId,providerInstanceId,model,childrenCount,providersByEnvironment,providers,useUsageView,
      builtForT3Version,runningT3Version,currentVersion}}
    usedTokens={contextWindow?.usedTokens??contextWindow?.tokensUsed}
    maxTokens={contextWindow?.maxTokens??contextWindow?.contextWindow??contextWindow?.totalTokens}
    usedPercentage={contextWindow?.usedPercentage}/>
}

export default UsageMonitorOverlay
