import React from 'react'
import {driverName,tokens,totals,canonicalDriver} from './model.js'
import {tr} from './i18n.js'
import {compact as ruCompact,palette} from './format.js'

function Chart({items,range,lang,local,compact,formatCost}) {
  const series=new Map()
  for(const b of items) {
    const key=b.hourStart||b.day
    const entry=series.get(key)||[]
    entry.push(b)
    series.set(key,entry)
  }
  const entries=[...series].sort(([a],[b])=>a.localeCompare(b)).map(([k,buckets])=>[k,totals(buckets)])
  const peak=Math.max(...entries.map(([,v])=>v.tokens),1)
  const label=k=>range==='24h'?new Date(k).toLocaleTimeString(lang,{hour:'2-digit',minute:'2-digit'}):k.slice(5).split('-').reverse().join('.')
  const labels=entries.map(([k],i)=>({k,i})).filter(({i})=>range==='24h' ? [0,Math.floor((entries.length-1)/2),entries.length-1].includes(i) : i===entries.length-1 || (i%Math.ceil(entries.length/5)===0&&i<entries.length-entries.length/9))
  return <div className="tm-chart">
    <div><strong>{local('Динамика расхода','Usage over time','用量趋势')}</strong><span>{local('токены','tokens','令牌')} · {range==='24h'?local('по часам','hourly','每小时'):local('по дням','daily','每天')}</span></div>
    <div className="tm-chart-plot">
      <div className="tm-yaxis"><span>{compact(peak)}</span><span>{compact(peak/2)}</span><span>0</span></div>
      <div className="tm-bars">{entries.map(([k,v])=><div key={k} title={k+' · '+v.tokens.toLocaleString(lang)+' '+local('токенов','tokens','令牌')+(v.priced?' · '+formatCost(v.cost,v.priced,v.unpriced):'')} style={{height:Math.max(.5,100*v.tokens/peak)+'%'}}/>)}</div>
      <div className="tm-xaxis">{entries.map(([k],i)=><span key={k}>{labels.some(item=>item.i===i)&&<small>{label(k)}</small>}</span>)}</div>
    </div>
  </div>
}

export function History({history,driver,range,lang='en',hiddenDrivers=[]}) {
  const t=tr(lang)
  const local=(ru,en,zh)=>lang==='ru'?ru:lang==='zh'?zh:en
  const compact=lang==='ru'?ruCompact:new Intl.NumberFormat(lang,{notation:'compact'}).format
  const formatCost=(cost,priced,unpriced,empty=local('Неполная','Partial','不完整'))=>priced?(unpriced?'~$':'$')+cost.toFixed(2):empty
  const raw=Array.isArray(history?.summary?.buckets)?history.summary.buckets:[]
  const hidden=new Set(hiddenDrivers.map(canonicalDriver))
  const selected=raw.filter(b=>driver==='all'||canonicalDriver(b.provider)===canonicalDriver(driver))
  const list=selected.filter(b=>!hidden.has(canonicalDriver(b.provider)))
  if(history?.status==='unavailable') return <p>{local('API истории расхода T3 недоступен.','T3 usage history API is unavailable.','T3 用量历史 API 不可用。')}</p>
  if(selected.length&&!list.length) return <p>{local('Провайдеры с историей скрыты в настройках.','All providers with usage history are hidden in Settings.','有使用记录的提供商均已在设置中隐藏。')}</p>
  if(!list.length) return <p>{{error:local('Не удалось прочитать историю T3.','Could not read T3 history.','无法读取 T3 历史记录。'),loading:local('Загружаем историю…','Loading history…','正在加载…')}[history?.status]||local('Нет истории за этот период. Проверь Usage access в T3.','No history for this period. Check Usage access in T3.','此期间没有记录。请检查 T3 用量访问权限。')}</p>
  const sum=totals(list)
  const models=new Map()
  for(const b of list) {
    const k=b.provider+' / '+b.model
    const prev=models.get(k)||{n:0,cost:0,priced:false,unpriced:false}
    const total=totals([b])
    models.set(k,{model:b.model||local('\u0411\u0435\u0437 \u043c\u043e\u0434\u0435\u043b\u0438','Unknown model','\u672a\u77e5\u6a21\u578b'),provider:b.provider,n:prev.n+total.tokens,cost:prev.cost+total.cost,priced:prev.priced||total.priced,unpriced:prev.unpriced||total.unpriced})
  }
  const sorted=[...models.values()].sort((a,b)=>b.n-a.n)
  return <>
    <div className="tm-metrics" aria-label={t.tabs.usage}>{[[local('Всего токенов','Total tokens','令牌总数'),compact(sum.tokens)],[local('Кеш','Cache','缓存'),compact(sum.cache)],[local('Оценка API','API estimate','API 估算'),formatCost(sum.cost,sum.priced,sum.unpriced)]].map(([k,v],i)=><div key={k} title={i===2&&sum.unpriced&&sum.cost>0?local('Не все записи оценены','Some records are not priced','部分记录未定价'):undefined}>{k}<strong>{v}</strong></div>)}</div>
    <Chart items={list} range={range} lang={lang} local={local} compact={compact} formatCost={formatCost}/>
    <div className="tm-report">
      <div><strong>{local('По моделям','By model','按模型')}</strong><span>{local('Доля токенов','Token share','令牌占比')}</span></div>
      {sorted.map(({model,provider,n,cost,priced,unpriced},i)=><div className="tm-model" key={provider+'/'+model}>
        <span style={{background:palette[i%palette.length]}}/><strong>{model}</strong><small>{driverName(provider)}</small>
        <em>{compact(n)} · {formatCost(cost,priced,unpriced,'—')}</em><span>{Math.round(100*n/(sum.tokens||1))}%</span></div>)}
    </div>
    <p>{local('Все аккаунты выбранного провайдера · вход без кеша','All accounts for this provider · uncached input','该提供商的所有账户 · 未缓存输入')} {compact(sum.input)} · {local('выход','output','输出')} {compact(sum.output)}. {local('Оценка по ценам API.','Based on API prices.','按 API 价格估算。')}</p>
  </>
}
