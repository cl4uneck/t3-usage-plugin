import React,{useRef,useState} from 'react'
import {driverName} from './model.js'
import {createHistoryStore,mergeHistoryBuckets,normalizeHistoryStore,queryHistory,exportHistoryJson,exportHistoryCsv,restoreHistoryJson} from './historyStore.js'
import {compact as ruCompact,palette,pct} from './format.js'
import {Filter} from './Filter.jsx'
import {label} from './Overview.jsx'

const ranges={day:'rangeDay',week:'rangeWeek',month:'rangeMonth','24h':'h24','7d':'d7','30d':'d30','90d':'d90','365d':'d365',all:'rangeAll'}
export const rangeLabel=(lang,range)=>label(lang,ranges[range],range[0].toUpperCase()+range.slice(1))

export function downloadText(content,filename,type='application/json') {
  const link=document.createElement('a')
  const url=URL.createObjectURL(new Blob([content],{type}))
  link.href=url
  link.download=filename
  try { link.click() } finally { setTimeout(()=>URL.revokeObjectURL(url),1000) }
}

// The legacy view receives a preselected range, including fixed-time demo snapshots.
export function historyView(history,historyStore,{range='day',now,driver='all',hiddenDrivers=[],groupBy='model'}={}) {
  const raw=Array.isArray(history?.summary?.buckets)?history.summary.buckets:[]
  const stored=Array.isArray(historyStore?.entries)
  const latest=raw.reduce((max,b)=>Math.max(max,Date.parse(b?.hourStart??b?.day)||0),0)
  const at=now??(!stored&&latest&&['24h','7d','30d','90d'].includes(range)?latest:Date.now())
  const base=stored?normalizeHistoryStore(historyStore):createHistoryStore({environmentId:raw[0]?.environmentId,
    retentionDays:range==='all'?null:range==='365d'?365:undefined})
  const store=base.entries.length||!raw.length?base:mergeHistoryBuckets(base,raw,{observedAt:at})
  const timeZone=Intl.DateTimeFormat().resolvedOptions().timeZone
  const result=queryHistory(store,{range,driver,hiddenDrivers,groupBy,now:at,timeZone})
  const allHidden=!result.series.length&&hiddenDrivers.length>0&&
    queryHistory(store,{range,driver,now:at,timeZone}).series.length>0
  return {...result,allHidden,store}
}

export const cost=sum=>sum.priced?(sum.partialPrice?'~$':'$')+sum.totalCostUsd.toFixed(2):'—'
const exact=(sum,lang)=>sum.tokens.toLocaleString(lang)+' '+label(lang,'tokens','tokens')+
  (sum.priced?' · '+label(lang,'reportedCost','Reported cost')+' $'+sum.reportedCostUsd+
    ' · '+label(lang,'estimatedCost','Estimated cost')+' $'+sum.estimatedCostUsd:'')+
  (sum.unpriced?' · '+label(lang,'unpriced','Some records are not priced'):'')

export function CostSummary({sum,lang}) {
  return <>
    {sum.priced&&<p title={exact(sum,lang)}>
      {label(lang,'reportedCost','Reported cost')} ${sum.reportedCostUsd.toFixed(2)} · {label(lang,'estimatedCost','Estimated cost')} ${sum.estimatedCostUsd.toFixed(2)}
    </p>}
    {sum.unpriced&&<p className="tm-missing-week">{label(lang,'unpriced','Some records are not priced')}</p>}
    <p>{label(lang,'reasoningInOutput','Reasoning tokens are included in output.')}</p>
  </>
}

function Chart({series,range,lang,compact,local}) {
  const peak=series.reduce((max,v)=>Math.max(max,v.tokens),1)
  const hourly=range==='24h'
  const monthly=series[0]?.key.length===7
  const tick=k=>hourly?new Date(k).toLocaleTimeString(lang,{hour:'2-digit',minute:'2-digit'}):
    (monthly?k:k.slice(5)).split('-').reverse().join('.')
  const interval=hourly?local('по часам','hourly','每小时'):monthly?local('по месяцам','monthly','每月'):local('по дням','daily','每天')
  const last=series.length-1
  const visible=i=>hourly||monthly?[0,Math.floor(last/2),last].includes(i):i===last||(i%Math.ceil(series.length/5)===0&&i<last-series.length/9)
  return <div className="tm-chart" style={{'--tm-chart-gap':Math.min(.65,40/series.length)+'cqw'}}>
    <div><strong>{local('Динамика расхода','Usage over time','用量趋势')}</strong><span>{local('токены','tokens','令牌')} · {interval}</span></div>
    <div className="tm-chart-plot">
      <div className="tm-yaxis"><span>{compact(peak)}</span><span>{compact(peak/2)}</span><span>0</span></div>
      <div className="tm-bars">{series.map(v=><div key={v.key} title={v.key+' · '+exact(v,lang)} style={{height:Math.max(.5,100*v.tokens/peak)+'%'}}/>)}</div>
      <div className="tm-xaxis">{series.map(({key},i)=><span key={key}>{visible(i)&&<small>{tick(key)}</small>}</span>)}</div>
    </div>
  </div>
}

function Backup({store,lang,onExportJson,onRestoreJson,onExportCsv,restoreStatus}) {
  const input=useRef(null)
  const [busy,setBusy]=useState(false)
  const [message,setMessage]=useState('')
  const failed=label(lang,'restoreFailed','Restore failed. History is unchanged.')
  const restored=label(lang,'restored','History restored.')
  const status=typeof restoreStatus==='string'?restoreStatus:restoreStatus?.ok===false?failed:restoreStatus?.ok?restored:''
  async function restore(event) {
    const file=event.target.files?.[0]
    event.target.value=''
    if(!file||busy)return
    setBusy(true)
    setMessage('')
    try {
      const raw=await file.text()
      const validated=restoreHistoryJson(store,raw)
      if(!validated.ok) {setMessage(failed);return}
      const result=await onRestoreJson(raw)
      if(result===false||result?.ok===false)setMessage(failed)
      else if(result===true||result?.ok)setMessage(restored)
    } catch {setMessage(failed)}
    finally {setBusy(false)}
  }
  function save(csv) {
    const content=csv?exportHistoryCsv(store):exportHistoryJson(store)
    const handler=csv?onExportCsv:onExportJson
    if(handler)handler(content)
    else downloadText(content,csv?'usage-history.csv':'usage-history.json',csv?'text/csv;charset=utf-8':'application/json')
  }
  return <>
    <div className="tm-backup-actions">
      <button type="button" onClick={()=>save(false)}>{label(lang,'backupJson','JSON Backup')}</button>
      <button type="button" disabled={busy||!onRestoreJson} onClick={()=>input.current?.click()}>{label(lang,'restoreJson','JSON Restore')}</button>
      <input type="file" hidden ref={input} accept=".json,application/json" onChange={restore}/>
      <button type="button" onClick={()=>save(true)}>{label(lang,'exportCsv','CSV Export')}</button>
    </div>
    {(message||status)&&<p role="status">{message||status}</p>}
  </>
}

export function History({history,driver='all',range='day',lang='en',hiddenDrivers=[],onRangeChange,historyStore,
  onExportJson,onRestoreJson,onExportCsv,restoreStatus,now}) {
  const [groupBy,setGroupBy]=useState('model')
  const local=(ru,en,zh)=>lang==='ru'?ru:lang==='zh'?zh:en
  const compact=lang==='ru'?ruCompact:new Intl.NumberFormat(lang,{notation:'compact'}).format
  const {store,totals:sum,groups,coverage,series,allHidden}=historyView(history,historyStore,{range,now,driver,hiddenDrivers,groupBy})
  const options=['model','provider','project','thread','account'].map(k=>[k,label(lang,k,k[0].toUpperCase()+k.slice(1))])
  const empty=allHidden?local('Провайдеры с историей скрыты в настройках.','All providers with usage history are hidden in Settings.','有使用记录的提供商均已在设置中隐藏。')
    :({unavailable:local('API истории расхода T3 недоступен.','T3 usage history API is unavailable.','T3 用量历史 API 不可用。'),
      error:local('Не удалось прочитать историю T3.','Could not read T3 history.','无法读取 T3 历史记录。'),
      loading:local('Загружаем историю…','Loading history…','正在加载…')}[history?.status]||
      local('Нет истории за этот период. Проверь Usage access в T3.','No history for this period. Check Usage access in T3.','此期间没有记录。请检查 T3 用量访问权限。'))
  return <>
    <div className="tm-tools">
      <Filter label={label(lang,'groupBy','Group by')} value={groupBy} onChange={setGroupBy} options={options}/>
      {onRangeChange&&<div className="tm-segment" style={{flexWrap:'wrap'}}>{Object.keys(ranges).map(v=>
        <button type="button" key={v} aria-pressed={range===v} onClick={()=>onRangeChange(v)}>{rangeLabel(lang,v)}</button>)}</div>}
    </div>
    {!series.length?<p>{empty}</p>:<>
      <div className="tm-metrics" aria-label={label(lang,'tabHistory','History')}>
        <div title={sum.tokens.toLocaleString(lang)}>{label(lang,'totalTokens','Total tokens')}<strong>{compact(sum.tokens)}</strong></div>
        <div title={sum.cache.toLocaleString(lang)}>{local('Кеш','Cache','缓存')}<strong>{compact(sum.cache)}</strong></div>
        <div title={exact(sum,lang)}>{label(lang,'cost','Cost')}<strong>{cost(sum)}</strong></div>
      </div>
      <Chart series={series} range={range} lang={lang} local={local} compact={compact}/>
      <div className="tm-report">
        <div><strong>{options.find(([v])=>v===groupBy)[1]}</strong><span>{local('Доля токенов','Token share','令牌占比')}</span></div>
        {['account','thread','project'].includes(groupBy)&&<p title={coverage.unattributedTokens.toLocaleString(lang)}>
          {label(lang,'unprovenShare','Unproven share')} · {sum.tokens?pct(100*coverage.unattributedTokens/sum.tokens):'—'} · {compact(coverage.unattributedTokens)}
        </p>}
        {groups.map((v,i)=>{
          const name=v.key==='unattributed'?label(lang,'unattributed','Unattributed'):groupBy==='provider'?driverName(v.key):v.key
          return <div className="tm-model" key={v.key} title={name+' · '+exact(v,lang)}>
            <span style={{background:palette[i%palette.length]}}/><strong>{name}</strong><small/>
            <em>{compact(v.tokens)} · {cost(v)}</em><span>{Math.round(100*v.tokens/(sum.tokens||1))}%</span>
          </div>
        })}
      </div>
      <div>
        <p title={sum.input.toLocaleString(lang)+' / '+sum.output.toLocaleString(lang)}>
          {label(lang,'uncachedInput','Uncached input')} {compact(sum.input)} · {local('выход','output','输出')} {compact(sum.output)}
        </p>
        <CostSummary sum={sum} lang={lang}/>
      </div>
    </>}
    <Backup {...{store,lang,onExportJson,onRestoreJson,onExportCsv,restoreStatus}}/>
  </>
}
