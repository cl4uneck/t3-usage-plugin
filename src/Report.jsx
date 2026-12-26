import React,{useState} from 'react'
import {clamp,driverName,formatResetTime,hasMissingExpectedWeekly,tone,windowLabel} from './model.js'
import {createDiagnostics,previewDiagnosticsExport,redactValue} from './diagnostics.js'
import {countdown,label,quotaStatus,reliableEta} from './Overview.jsx'
import {CostSummary,cost,downloadText,historyView,rangeLabel} from './History.jsx'
import {pct} from './format.js'

const emptyLog=createDiagnostics()

function Diagnostics({diagnostics,onClearDiagnostics,lang}) {
  const log=Array.isArray(diagnostics?.entries)?diagnostics:emptyLog
  const [preview,setPreview]=useState(null)
  const [message,setMessage]=useState('')
  // Export exactly the reviewed snapshot. A changed ring requires a new preview.
  const json=preview?.source===log?preview.json:null
  function toggle() {
    setMessage('')
    if(json) {setPreview(null);return}
    const safe={...log,entries:redactValue(log.entries)}
    setPreview({source:log,json:previewDiagnosticsExport(safe).json})
  }
  async function copy() {
    if(!json)return
    try {
      await navigator.clipboard.writeText(json)
      setMessage(label(lang,'copied','Copied'))
    } catch {setMessage(label(lang,'copyFailed','Copy failed. Select the preview to copy it manually.'))}
  }
  function clear() {
    setMessage('')
    setPreview(null)
    onClearDiagnostics?.()
  }
  return <section className="tm-report tm-diagnostics">
    <div><strong>{label(lang,'diagnosticsTitle','Diagnostics')}</strong>
      <span>{label(lang,'localLog','Local log')} · {log.entries.length} / {log.maxEntries??emptyLog.maxEntries}</span></div>
    <div className="tm-data-actions">
      <button type="button" aria-expanded={!!json} onClick={toggle}>
        {json?label(lang,'hidePreview','Hide preview'):label(lang,'previewRedacted','Preview redacted JSON')}</button>
      <button type="button" disabled={!json} onClick={copy}>{label(lang,'copyJson','Copy JSON')}</button>
      <button type="button" disabled={!json} onClick={()=>json&&downloadText(json,'usage-diagnostics.json')}>
        {label(lang,'downloadJson','Download JSON')}</button>
      <button type="button" disabled={!onClearDiagnostics||!log.entries.length} onClick={clear}>{label(lang,'clearLog','Clear log')}</button>
    </div>
    {json&&<pre className="tm-diagnostics-preview" tabIndex={0}>{json}</pre>}
    {json&&message&&<p role="status">{message}</p>}
  </section>
}

function nearestWindows(rows,now) {
  let depletion=null,reset=null,partial=!rows.length
  for(const row of rows) {
    if(!row.groups.length||row.live===false||row.status&&row.status!=='enabled') {
      partial=true
      continue
    }
    for(const group of row.groups) {
      if(group.incompleteWeekly||hasMissingExpectedWeekly(row,group)||!group.windows.length)partial=true
      for(const win of group.windows) {
        if(win.stale||Number.isFinite(win.savedAt)||!Number.isFinite(win.used)||!Number.isFinite(win.reset)||win.reset<=now) {
          partial=true
          continue
        }
        const entry={row,group,win}
        if(!reset||win.reset<reset.win.reset)reset=entry
        const eta=win.used>=100?0:reliableEta(win)
        if(eta===null)partial=true
        else if(now+eta<win.reset&&(!depletion||eta<depletion.eta))depletion={...entry,eta}
      }
    }
  }
  return {depletion,reset,partial}
}

function QuotaSummary({entry,title,lang,now,colorThresholds}) {
  if(!entry)return <p>{title} · {label(lang,'noData','No data')}</p>
  const {row,group,win,eta}=entry
  const status=tone(100-win.used,colorThresholds)
  const time=eta===undefined?formatResetTime(win.reset,lang,now)+' ('+countdown(win.reset-now,lang)+')':
    eta===0?label(lang,'now','Now'):countdown(eta,lang)
  return <div className={'tm-tools '+status}>
    <span>{title} · {row.name||row.id} · {group.name||driverName(row.driver)} · {windowLabel(win,lang)}</span>
    <strong style={{color:'var(--tone)'}}>{pct(100-win.used)} {label(lang,'remaining','remaining')} · {quotaStatus(status,lang)} · {time}</strong>
  </div>
}

function chatUsage(ctx,lang) {
  const used=ctx?.usedTokens??ctx?.tokensUsed
  const max=ctx?.maxTokens??ctx?.contextWindow??ctx?.totalTokens
  const counts=Number.isFinite(used)&&used>=0&&Number.isFinite(max)&&max>0
  const percentage=Number.isFinite(ctx?.usedPercentage)?ctx.usedPercentage:counts?100*used/max:null
  if(percentage===null)return null
  const tokens=counts?used.toLocaleString(lang)+' / '+max.toLocaleString(lang)+' · ':''
  return tokens+pct(clamp(percentage))+' '+label(lang,'used','used')
}

export function Report({rows=[],history,historyStore,contextWindow,diagnostics,onClearDiagnostics,lang='en',
  colorThresholds,now=Date.now(),range='day',driver='all',hiddenDrivers=[]}) {
  const {depletion,reset,partial}=nearestWindows(rows,now)
  const {totals:sum,series}=historyView(history,historyStore,{now,range,driver,hiddenDrivers})
  const context=chatUsage(contextWindow,lang)
  return <>
    <section className="tm-report">
      <div><strong>{label(lang,'instanceQuota','Instance quota')}</strong>
        {(partial||!context||!series.length||sum.unpriced)&&<span className="tm-missing-week">{label(lang,'partialCoverage','Partial coverage')}</span>}</div>
      <QuotaSummary entry={depletion} title={label(lang,'nearestDepletion','Nearest depletion')} {...{lang,now,colorThresholds}}/>
      <QuotaSummary entry={reset} title={label(lang,'nearestReset','Nearest reset')} {...{lang,now,colorThresholds}}/>
      <p>{label(lang,'chatContext','Chat context')} · {context??label(lang,'noData','No data')}</p>
    </section>
    <section className="tm-report">
      <div><strong>{label(lang,'driverHistory','Driver history')} · {driver==='all'?label(lang,'allProviders','All providers'):driverName(driver)}</strong>
        <span>{rangeLabel(lang,range)}</span></div>
      {series.length?<><div className="tm-tools">
        <span>{label(lang,'totalTokens','Total tokens')} · {sum.tokens.toLocaleString(lang)}</span>
        <strong title={sum.priced?'$'+sum.totalCostUsd:undefined}>{label(lang,'cost','Cost')} · {cost(sum)}</strong>
      </div>
      <CostSummary sum={sum} lang={lang}/></>:<p>{label(lang,'noData','No data')}</p>}
    </section>
    <Diagnostics {...{diagnostics,onClearDiagnostics,lang}}/>
  </>
}
