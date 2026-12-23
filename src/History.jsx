import React from 'react'
import {driverName,tokens,totals} from './model.js'
import {tr} from './i18n.js'
import {compact as ruCompact,palette} from './format.js'

function Chart({items,range,lang,local}) {
  const series=new Map()
  for(const b of items) {
    const key=b.hourStart||b.day
    series.set(key,(series.get(key)||0)+tokens(b))
  }
  const entries=[...series].sort(([a],[b])=>a.localeCompare(b))
  const peak=Math.max(...entries.map(e=>e[1]),1)
  const label=k=>range==='24h'?new Date(k).toLocaleTimeString(lang,{hour:'2-digit',minute:'2-digit'}):k.slice(5).split('-').reverse().join('.')
  const labels=entries.filter((_,i)=>i===entries.length-1 || (i%Math.ceil(entries.length/5)===0&&i<entries.length-entries.length/9))
  return <div className="tm-chart">
    <div><strong>{local('Динамика расхода','Usage over time','用量趋势')}</strong><span>{local('токены','tokens','令牌')} · {range==='24h'?local('по часам','hourly','每小时'):local('по дням','daily','每天')}</span></div>
    <div className="tm-bars">{entries.map(([k,v])=><div key={k} title={label(k)+' · '+v.toLocaleString(lang)} style={{height:Math.max(.5,100*v/peak)+'%'}}/>)}</div>
    <div>{labels.map(([k])=><span key={k}>{label(k)}</span>)}</div>
  </div>
}

export function History({history,driver,range,lang='ru'}) {
  const t=tr(lang)
  const local=(ru,en,zh)=>lang==='ru'?ru:lang==='zh'?zh:en
  const compact=lang==='ru'?ruCompact:new Intl.NumberFormat(lang,{notation:'compact'}).format
  const list=(history?.summary?.buckets||[]).filter(b=>driver==='all'||b.provider===(driver==='claudeAgent'?'claude':driver))
  if(!list.length) return <p>{{error:local('Не удалось прочитать историю T3.','Could not read T3 history.','无法读取 T3 历史记录。'),loading:local('Загружаем историю…','Loading history…','正在加载…')}[history?.status]||local('Нет истории за этот период. Проверь Usage access в T3.','No history for this period. Check Usage access in T3.','此期间没有记录。请检查 T3 用量访问权限。')}</p>
  const sum=totals(list)
  const models=new Map()
  for(const b of list) {
    const k=b.provider+' / '+b.model
    models.set(k,{model:b.model||local('Без модели','Unknown model','未知模型'),provider:b.provider,n:(models.get(k)?.n||0)+tokens(b)})
  }
  const sorted=[...models.values()].sort((a,b)=>b.n-a.n)
  return <>
    <div className="tm-metrics" aria-label={t.tabs.usage}>{[[local('Всего токенов','Total tokens','令牌总数'),compact(sum.tokens)],[local('Кеш','Cache','缓存'),compact(sum.cache)],[local('Оценка API','API estimate','API 估算'),sum.unpriced?local('Неполная','Partial','不完整'):'$'+sum.cost.toFixed(2)]].map(([k,v])=><div key={k}>{k}<strong>{v}</strong></div>)}</div>
    <Chart items={list} range={range} lang={lang} local={local}/>
    <div className="tm-report">
      <div><strong>{local('По моделям','By model','按模型')}</strong><span>{local('Доля токенов','Token share','令牌占比')}</span></div>
      {sorted.map(({model,provider,n},i)=><div className="tm-model" key={provider+'/'+model}>
        <span style={{background:palette[i%palette.length]}}/><strong>{model}</strong><small>{driverName(provider)}</small>
        <em>{compact(n)}</em><span>{Math.round(100*n/(sum.tokens||1))}%</span></div>)}
    </div>
    <p>{local('Все аккаунты выбранного провайдера · вход без кеша','All accounts for this provider · uncached input','该提供商的所有账户 · 未缓存输入')} {compact(sum.input)} · {local('выход','output','输出')} {compact(sum.output)}. {local('Оценка по ценам API.','Based on API prices.','按 API 价格估算。')}</p>
  </>
}
