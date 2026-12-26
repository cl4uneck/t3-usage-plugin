import React,{useMemo,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {demo,demoRunEvents,demoHistoryBuckets} from './demo.js'
import {Monitor} from './Monitor.jsx'
import {DEFAULT_PREFS,useRefreshAction} from './host'
import {createHistoryStore,mergeHistoryBuckets,pruneHistory,restoreHistoryJson} from './historyStore.js'
import {APP_VERSION} from './version.js'

const start=Date.UTC(2026,11,16,16)
const runEvents=demoRunEvents(start)

function Example() {
  const [now,setNow]=useState(start)
  const [range,setRange]=useState('24h')
  const [prefs,update]=useState(DEFAULT_PREFS)
  const [removed,remove]=useState([])
  const [journal,save]=useState(()=>mergeHistoryBuckets(createHistoryStore({environmentId:'demo'}),[
    ...demo(start,'90d').history.summary.buckets,...demo(start,'24h').history.summary.buckets,...demoHistoryBuckets(start)
  ],{observedAt:start}))
  const lang=prefs.lang==='auto'?'en':prefs.lang
  const setPrefs=patch=>update(previous=>({...previous,...patch}))
  const data=useMemo(()=>{
    const sample=demo(now,'24h')
    return {...sample,tracked:sample.tracked.filter(row=>!removed.includes(row.id))}
  },[now,removed])
  const onRefreshUsage=async()=>setNow(previous=>previous+60000)
  const {refresh,refreshing,canRefresh}=useRefreshAction(onRefreshUsage)
  const historyStore=useMemo(()=>pruneHistory(journal,now,prefs.historyRetentionDays),[journal,now,prefs.historyRetentionDays])
  function onRestoreJson(raw) {
    const result=restoreHistoryJson(historyStore,raw,{now})
    if(result.ok)save(result.store)
    return result.ok
  }
  return <Monitor example initialOpen currentVersion={APP_VERSION} onRefresh={refresh}
    onRemoveAccount={(_,id)=>remove(previous=>[...previous,id])}
    {...{data,now,runEvents,range,setRange,prefs,setPrefs,lang,refreshing,canRefresh,historyStore,onRestoreJson}}/>
}
createRoot(document.getElementById('monitor')).render(<Example/>)
