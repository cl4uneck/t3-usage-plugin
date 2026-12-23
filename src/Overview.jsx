import React from 'react'
import {Clock3,Hourglass,Sparkles,Sun,Waypoints} from 'lucide-react'
import {driverName,duration,suggest,tone,formatResetTime,shortWindowLabel} from './model.js'
import {pct} from './format.js'
import {ProviderIcon} from './ProviderIcon.jsx'
import {tr} from './i18n.js'

export function countdown(ms,lang) {
  const value=duration(ms)
  if(lang==='ru')return value
  const units=lang==='zh'?['天','小时','分钟']:['d','h','min']
  return value.replace(' д',units[0]).replace(' ч',units[1]).replace(' мин',units[2])
}

function deadline(win,now) {
  if(!win||win.stale)return Infinity
  if(win.prediction?.risk)return now+win.prediction.eta
  return Number.isFinite(win.reset)?win.reset:Infinity
}

function Quota({win,used,now,lang}) {
  const time=countdown(win.reset-now,lang)
  const title=tr(lang).resetAt+': '+formatResetTime(win.reset,lang,now)+' ('+time+')'
  const remaining=100-win.used
  const v=used?win.used:remaining
  return <div title={title} className={'tm-window '+(win.stale?'stale':tone(remaining))}>
    <span>{lang==='ru'?win.label:shortWindowLabel(win,lang)}</span><i><b style={{width:(win.stale?0:v)+'%'}}/></i>
    <strong>{win.stale?'—':pct(v)}</strong>
    <small title={title}><Clock3 size={12}/>{win.stale?(lang==='ru'?'Обновить':tr(lang).retry):time}</small>
  </div>
}

export function Overview({rows,now,used,lang='ru',allHidden=false}) {
  const local=(ru,en,zh)=>lang==='ru'?ru:lang==='zh'?zh:en
  const compare=(a,b)=>deadline(a,now)-deadline(b,now)||b.used-a.used
  const sections=rows.map(row=>{
    const groups=row.groups.map(g=>({...g,windows:[...g.windows].sort(compare)}))
    const next=Math.min(...groups.map(g=>deadline(g.windows[0],now)))
    return {...row,groups,next}
  }).sort((a,b)=>a.next-b.next)
  const pick=suggest(rows)
  const risks=rows.flatMap(r=>r.groups.flatMap(g=>g.windows.filter(w=>w.prediction?.risk).map(w=>({...w,name:g.name,account:r.name})))).sort((a,b)=>a.prediction.eta-b.prediction.eta)
  const risk=risks[0]
  return <>
    <div className="tm-list">
      {sections.map(row=><section key={row.id}>
        <header><ProviderIcon driver={row.driver}/>
        <strong>{driverName(row.driver)}</strong><em>{row.name}</em></header>
        {row.groups.length===0 && <p>{local('Сервис не передал квоту','No quota reported','未提供配额')}</p>}
        {row.groups.map(g=><div className="tm-group" key={g.name}>
          {row.driver==='antigravity' && <div className="tm-pool">{g.name==='Gemini'?<Sparkles size={14}/>:<Sun size={14}/>} {g.name}</div>}
          <div className="tm-windows">{g.windows.map(w=><Quota key={w.key} win={w} used={used} now={now} lang={lang}/>)}</div>
        </div>)}
      </section>)}
      {!rows.length && <p>{allHidden
        ?local('Все провайдеры скрыты в фильтрах.','All providers are hidden by filters.','所有提供商均已在筛选器中隐藏。')
        :local('Нет подключённых аккаунтов в этом окружении.','No connected accounts in this environment.','当前环境没有已连接的账户。')}</p>}
    </div>
    <div className="tm-insights">
      <div className={risk?'warn':''}><div><Hourglass size={15}/>{local('Прогноз','Forecast','预测')}</div>
        <strong>{risk?risk.name+' · '+countdown(risk.prediction.eta,lang):local('Нет прогноза исчерпания','No exhaustion forecast','暂无耗尽预测')}</strong>
        <p>{risk?risk.account+local(' · лимит закончится до сброса при текущем темпе.',' · At this rate the quota will run out before reset.',' · 按当前速度，配额将在重置前耗尽。'):local('Нужны 15 минут наблюдений и рост расхода. Учитываем сброс.','Requires 15 minutes of increasing usage. Resets are included.','需要观察用量增长至少 15 分钟，并考虑重置。')}</p>
      </div>
      <div className="ok"><div><Waypoints size={16}/>{local('Делегирование','Delegation','委派')}</div>
        <strong>{pick?pick.name+' · '+pick.account:local('Нет рекомендации','No recommendation','暂无建议')}</strong>
        <p>{pick?local('По доступной квоте. Минимальный остаток по окнам — ','Lowest remaining quota across windows is ','各时间窗口最低剩余配额为 ')+pct(pick.score)+'.':local('Нет подходящих окон с запасом выше 25%.','No eligible windows above 25%.','没有剩余配额超过 25% 的可用窗口。')}</p>
      </div>
    </div>
  </>
}
