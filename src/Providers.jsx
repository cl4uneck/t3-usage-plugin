import React,{useState} from 'react'
import {Star} from 'lucide-react'
import {Filter} from './Filter.jsx'
import {pct} from './format.js'
import {driverName,formatAge,formatResetTime,windowLabel,windowFreshness} from './model.js'
import {countdown,label} from './Overview.jsx'

function Reading({row,win,group,now,lang}) {
  const {stale,ageMs}=windowFreshness({...win,live:row.live},row.checked,now)
  const timed=Number.isFinite(win.reset)
  const expired=timed&&win.reset<=now
  const retained=Number.isFinite(win.savedAt)
  return <div className="tm-reading">
    <span title={group}>{windowLabel(win,lang)}</span>
    <strong>{stale&&label(lang,'previously','Previously')+' '}
      {Number.isFinite(win.used)?pct(100-win.used)+' '+label(lang,'remaining','remaining'):'—'}</strong>
    {retained&&<small title={new Date(win.savedAt).toLocaleString(lang)}>
      {label(lang,'carriedReading','Absent from latest response')} · {formatAge(ageMs,lang)}</small>}
    <span title={timed?new Date(win.reset).toLocaleString(lang):undefined}>
      {timed?<>{label(lang,'resetAt','Resets')} {formatResetTime(win.reset,lang,now)} · {expired
        ?label(lang,'expiredReset','Expired · reset unconfirmed'):countdown(win.reset-now,lang)}</>
        :label(lang,'unknownReset','Reset time unknown')}</span>
  </div>
}

export function Providers({rows=[],now=Date.now(),lang='en',allHidden=false,activeAccountId,
  hiddenAccounts=[],onToggleAccount,hiddenGroups=[],onToggleGroup,favoriteAccounts=[],onToggleFavorite,onRemoveAccount}) {
  const local=(ru,en,zh)=>lang==='ru'?ru:lang==='zh'?zh:en
  const states={enabled:local('Включён','Enabled','已启用'),disabled:local('Отключён','Disabled','已禁用'),missing:local('Нет в списке T3','Missing from T3','未在 T3 中列出')}
  const [status,select]=useState('all')
  const shown=rows.filter(r=>status==='all'||status===r.status)
    .sort((a,b)=>Number(b.id===activeAccountId)-Number(a.id===activeAccountId))
  return <>
    <div className="tm-tools">
      <Filter label={label(lang,'state','State')} value={status} onChange={select} options={[
        ['all',local('Все состояния','All states','所有状态')],['enabled',states.enabled],['disabled',states.disabled],['missing',states.missing]
      ]}/>
      <span>{label(lang,'tabAccounts','Accounts')} · {shown.length}</span>
    </div>
    <div className="tm-list tm-tracked">
      {!shown.length&&<section>{allHidden?local('Все провайдеры скрыты в настройках.','All providers are hidden in Settings.','所有提供商均已在设置中隐藏。'):local('Нет аккаунтов в этой категории','No accounts in this category','此类别没有账户')}</section>}
      {shown.map(r=>{
        const active=r.id===activeAccountId
        const scoped=r.driver+':'+r.id
        const accountKey=hiddenAccounts.includes(scoped)?scoped:r.id
        const favoriteKey=favoriteAccounts.includes(scoped)?scoped:r.id
        const favorite=favoriteAccounts.includes(favoriteKey)
        const name=r.name||r.id
        const driver=driverName(r.driver)
        const checked=Number.isFinite(r.checked)
        const empty=!r.groups.length
        const noQuota=local('Нет данных о квоте','No quota data','没有配额数据')
        return <section key={r.driver+':'+r.id} className={active?'tm-account-active':undefined} aria-current={active||undefined}>
          <header><strong>{driver}</strong>
            {name.trim().toLowerCase()!==driver.trim().toLowerCase()&&<em title={name}>{name}</em>}
            {active&&<span className="tm-tag">{label(lang,'activeAccount','Active account')}</span>}
            {onToggleFavorite&&<button type="button" className="tm-favorite" aria-pressed={favorite}
              aria-label={label(lang,'favorite','Favorite')+' · '+name} onClick={()=>onToggleFavorite(favoriteKey)}>
              <Star size={16} fill={favorite?'currentColor':'none'}/></button>}
            <span className={r.status}>{states[r.status]??label(lang,'unknown','Unknown')}</span></header>
          <div className="tm-tools tm-account-meta">
            <small title={checked?new Date(r.checked).toLocaleString(lang):undefined}>
              {empty&&noQuota}
              {empty&&checked&&' · '}
              {checked?<>{r.live?local('По данным T3','Reported by T3','T3 数据'):local('Последние данные','Last reading','上次数据')} · {formatAge(Math.max(0,now-r.checked),lang)}</>
                :!empty&&local('Время проверки неизвестно','Check time unknown','检查时间未知')}</small>
            <div className="tm-account-actions">
              {onToggleAccount&&<label><input type="checkbox" checked={!hiddenAccounts.includes(accountKey)}
                aria-label={label(lang,'show','Show')+' · '+name} onChange={()=>onToggleAccount(accountKey)}/>{label(lang,'show','Show')}</label>}
              {onRemoveAccount&&<button type="button" onClick={()=>onRemoveAccount(r.driver,r.id)}>
                {label(lang,'removeSnapshot','Remove profile snapshot')}</button>}
            </div>
          </div>
          {r.groups.map(g=>{
            const key=[g.name,r.driver+':'+g.name].find(k=>hiddenGroups.includes(k))??r.id+':'+g.name
            return <div className="tm-group" key={g.name}>
              {onToggleGroup?<label className="tm-pool"><input type="checkbox" checked={!hiddenGroups.includes(key)}
                aria-label={[label(lang,'show','Show'),name,g.name].join(' · ')} onChange={()=>onToggleGroup(key)}/>{g.name}</label>
                :<div className="tm-pool">{g.name}</div>}
              {g.windows.map(w=><Reading key={w.key} row={r} win={w} group={g.name} now={now} lang={lang}/>)}
            </div>
          })}
        </section>
      })}
    </div>
  </>
}
