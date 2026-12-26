import React from 'react'
import {Clock3,Hourglass,Sparkles,Sun,Waypoints} from 'lucide-react'
import {driverName,duration,tone,formatAge,formatResetTime,windowLabel,hasMissingExpectedWeekly} from './model.js'
import {recommendSwitch} from './forecast.js'
import {pct} from './format.js'
import {ProviderIcon} from './ProviderIcon.jsx'
import {tr} from './i18n.js'

const t=(lang,key)=>tr(lang)?.[key]
export function label(lang,key,fallback) {
  const value=t(lang,key)
  return typeof value==='string' && value && value!==key ? value : fallback
}

export function countdown(ms,lang) {
  const value=duration(ms)
  if(lang==='ru')return value
  const units=lang==='zh'?['天','小时','分钟']:['d','h','min']
  return value.replace(' д',units[0]).replace(' ч',units[1]).replace(' мин',units[2])
}

export function quotaStatus(status,lang) {
  const [key,fallback]={
    ok:['statusOk','OK'],warn:[lang==='en'?'statusWarnShort':'statusWarn','Warn'],
    danger:[lang==='en'?'statusLow':'statusDanger','Low'],stale:['statusStale','Stale']
  }[status]
  return label(lang,key,fallback)
}

export function reliableEta(w) {
  const p=w.prediction
  return !w.stale && p?.reliable && Number.isFinite(p.eta) && p.eta>=0 ? p.eta : null
}

function deadline(win,now) {
  if(!win||win.stale)return Infinity
  const eta=reliableEta(win)
  return Math.min(eta===null?Infinity:now+eta,Number.isFinite(win.reset)?win.reset:Infinity)
}

function Quota({win,used,now,lang,colorThresholds}) {
  const timed=Number.isFinite(win.reset)
  const time=timed && win.reset>now ? countdown(win.reset-now,lang) : null
  const reset=timed?formatResetTime(win.reset,lang,now):label(lang,'unknownReset','Reset time unknown')
  const title=timed?label(lang,'resetAt','Resets')+' · '+reset+(time?' ('+time+')':''):reset
  const reading=Number.isFinite(win.used)
  const left=100-win.used
  const v=used?win.used:left
  const status=win.stale||!reading?'stale':tone(left,colorThresholds)
  const age=Number.isFinite(win.ageMs)?formatAge(win.ageMs,lang):null
  const p=win.prediction
  const eta=reliableEta(win)
  const bound=ms=>ms===0?label(lang,'now','Now'):countdown(ms,lang)
  return <>
    <div title={title} className={'tm-window '+status}>
      <span>{windowLabel(win,lang)}</span><i><b style={{width:(reading?v:0)+'%'}}/></i>
      <strong>{reading?pct(v):'—'}</strong>
      <small>{quotaStatus(status,lang)} {status==='stale'
        ?reading&&(age||label(lang,'ageUnknown','Age unknown'))
        :time&&<><Clock3 size={12}/>{time}</>}</small>
    </div>
    {win.models?.length>1&&<p title={label(lang,'modelsShared','Models share this limit.')}>
      {label(lang,'models','Models')}: {win.models.join(', ')}</p>}
    {eta!==null&&eta>0&&Number.isFinite(p.etaLow)&&Number.isFinite(p.etaHigh)&&
      <p>{label(lang,'forecastBounds','Forecast range')} · {bound(p.etaLow)}–{bound(p.etaHigh)}
        {!p.risk&&' · '+label(lang,'resetFirst','Reset expected first')}</p>}
  </>
}

export function Overview({rows=[],now=Date.now(),used,lang='en',allHidden=false,
  onRefresh,refreshing=false,canRefresh=true,colorThresholds,currentDriver,currentModel,compatibleModels}) {
  const local=(ru,en,zh)=>lang==='ru'?ru:lang==='zh'?zh:en
  const compare=(a,b)=>deadline(a,now)-deadline(b,now)||b.used-a.used
  const sections=rows.map(row=>{
    const groups=row.groups.map(g=>({...g,incompleteWeekly:g.incompleteWeekly||hasMissingExpectedWeekly(row,g),
      windows:[...g.windows].sort(compare)}))
    const next=Math.min(...groups.map(g=>deadline(g.windows[0],now)))
    return {...row,groups,next}
  }).sort((a,b)=>a.next-b.next)
  const pick=recommendSwitch(sections,{currentDriver,currentModel,compatibleModels,now})
  const risk=sections.flatMap(r=>r.groups.flatMap(g=>g.windows
    .filter(w=>w.prediction?.risk&&reliableEta(w)!==null)
    .map(w=>({win:w,name:g.name,account:r.name})))).sort((a,b)=>a.win.prediction.eta-b.win.prediction.eta)[0]
  return <>
    {onRefresh&&<div className="tm-tools"><button type="button" disabled={!canRefresh||refreshing}
      aria-busy={refreshing} onClick={()=>onRefresh()}>
      {refreshing?label(lang,'refreshing','Refreshing…'):label(lang,'refresh','Refresh')}</button></div>}
    <div className="tm-list">
      {sections.map(row=><section key={row.driver+':'+row.id}>
        <header><ProviderIcon driver={row.driver}/>
        <strong>{driverName(row.driver)}</strong><em>{row.name}</em></header>
        {row.groups.length===0 && <p>{local('Сервис не передал квоту','No quota reported','未提供配额')}</p>}
        {row.groups.map(g=><div className="tm-group" key={g.name}>
          {row.driver==='antigravity' && <div className="tm-pool">{g.name==='Gemini'?<Sparkles size={14}/>:<Sun size={14}/>} {g.name}</div>}
          {g.incompleteWeekly&&<span className="tm-missing-week">{label(lang,'missingWeekly','Weekly limit unavailable')}</span>}
          <div className="tm-windows">{g.windows.map(w=><Quota key={w.key} win={w} used={used} now={now} lang={lang} colorThresholds={colorThresholds}/>)}</div>
        </div>)}
      </section>)}
      {!rows.length && <p>{allHidden
        ?local('Все провайдеры скрыты в фильтрах.','All providers are hidden by filters.','所有提供商均已在筛选器中隐藏。')
        :local('Нет подключённых аккаунтов в этом окружении.','No connected accounts in this environment.','当前环境没有已连接的账户。')}</p>}
    </div>
    <div className="tm-insights">
      <div className={risk?'warn':''} style={pick?undefined:{gridColumn:'1 / -1'}}>
        <div><Hourglass size={15}/>{local('Прогноз','Forecast','预测')}</div>
        {risk?<><strong>{risk.name} · {windowLabel(risk.win,lang)} · {risk.win.prediction.eta===0
          ?local('Прогнозный лимит достигнут','Projected limit reached','预计已达到限额')
          :countdown(risk.win.prediction.eta,lang)}</strong>
          <p>{risk.account} · {risk.win.prediction.eta===0?label(lang,'waitingReset','Waiting for a fresh reading or reset.')
            :label(lang,'beforeReset','At this rate the quota will run out before reset.')}</p></>
          :<p>{local('Нет прогноза исчерпания','No exhaustion forecast','暂无耗尽预测')}</p>}
      </div>
      {pick&&<div className="ok"><div><Waypoints size={16}/>{label(lang,'switchSuggestion','Suggested switch')}</div>
        <strong>{pick.group} · {pick.account}</strong>
        <p>{label(lang,'switchReason','Highest minimum remaining across windows')} · {pct(pick.rationale.remainingPercent)}
          {pick.rationale.limitingWindow&&' · '+pick.rationale.limitingWindow}</p>
        <p>{label(lang,lang==='en'?'manualOnly':'manualSwitchOnly','Manual switch only')}</p>
      </div>}
    </div>
  </>
}
