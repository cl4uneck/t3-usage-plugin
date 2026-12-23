import React,{useState} from 'react'
import {Filter} from './Filter.jsx'
import {pct} from './format.js'
import {driverName,windowLabel} from './model.js'

import {tr} from './i18n.js'
import {countdown} from './Overview.jsx'

export function Providers({rows,now,lang='en',allHidden=false}) {
  const t=tr(lang)
  const local=(ru,en,zh)=>lang==='ru'?ru:lang==='zh'?zh:en
  const states={enabled:local('Включён','Enabled','已启用'),disabled:local('Отключён','Disabled','已禁用'),missing:local('Нет в списке T3','Missing from T3','未在 T3 中列出')}
  const [status,select]=useState('all')
  const shown=rows.filter(r=>status==='all'||status===r.status)
  return <>
    <div className="tm-tools">
      <Filter label={t.state} value={status} onChange={select} options={[
        ['all',local('Все состояния','All states','所有状态')],['enabled',local('Включённые','Enabled','已启用')],['disabled',local('Отключённые','Disabled','已禁用')],['missing',local('Нет в списке T3','Missing from T3','未在 T3 中列出')]
      ]}/>
      <span>{local('Аккаунтов','Accounts','账户')} · {shown.length}</span>
    </div>
    <div className="tm-list tm-tracked">
      {!shown.length&&<section>{allHidden?local('Все провайдеры скрыты в настройках.','All providers are hidden in Settings.','所有提供商均已在设置中隐藏。'):local('Нет аккаунтов в этой категории','No accounts in this category','此类别没有账户')}</section>}
      {shown.map(r=><section key={r.driver+':'+r.id}>
        <header><strong>{driverName(r.driver)}</strong><em title={r.name}>{r.name}</em>
          <span className={r.status}>{states[r.status]}</span></header>
        {!r.groups.length?<small>{local('Нет данных о квоте','No quota data','没有配额数据')}</small>:<>
          <small>{r.live?local('По данным T3','Reported by T3','T3 数据'):local('Последние данные','Last reading','上次数据')}{Number.isFinite(r.checked)?' · '+new Date(r.checked).toLocaleString(lang,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}):local(' · время проверки неизвестно',' · Check time unknown',' · 检查时间未知')}</small>
          {r.groups.map(g=>g.windows.map(w=>{
            const timed=Number.isFinite(w.reset)
            const expired=timed&&w.reset<=now
            const retained=Number.isFinite(w.savedAt)
            return <div className="tm-reading" key={g.name+':'+w.key}>
              <span>{g.name} · {windowLabel(w,lang)}</span>
              <strong>{!r.live||expired||retained?local('Было ','Previously ','此前 '):''}{pct(100-w.used)}{local(' ост.',' left',' 剩余')}</strong>
              <span title={timed?new Date(w.reset).toLocaleString(lang):''}>{retained?local('Нет в новом ответе · ','Absent from latest response · ','最新响应未包含 · ')+new Date(w.savedAt).toLocaleString(lang):expired?local('Срок прошёл · сброс не подтверждён','Expired · reset unconfirmed','已过期 · 重置未确认'):timed?local('Ожидаемый сброс через ','Expected reset in ','距离预计重置 ')+countdown(w.reset-now,lang):local('Срок сброса неизвестен','Reset time unknown','重置时间未知')}</span>
            </div>
          }))}
        </>}
      </section>)}
    </div>
  </>
}
