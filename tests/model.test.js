import {forecast,sample} from '../src/forecast.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {minute as m,accounts,compactQuota,duration,suggest,tone,totals,shortWindowLabel,windowLabel,formatResetTime,providerBarItems} from '../src/model.js'
import {demo} from '../src/demo.js'

const now=Date.UTC(2026,11,16,12)
const reset=now+90*m
const data=demo(now,'24h')
test('instances stay separate and third party allowance is shared',()=>{
  const rows=accounts(data.providers,now)
  assert.deepEqual(rows.map(r=>r.id),['work','lab','agy'])
  assert.deepEqual(rows[2].groups.map(g=>g.name),['Gemini','Claude / GPT'])
  assert.equal(suggest(rows).score,71)
})
test('disabled and unavailable providers do not win',()=>{
  const rows=accounts([{...data.providers[0],enabled:false},{instanceId:'empty'}],now)
  assert.equal(rows.length,1)
  assert.equal(suggest(rows),undefined)
})
test('expired and old snapshots are excluded',()=>{
  assert.equal(suggest(accounts(data.providers,now+300*m)),undefined)
  const p=structuredClone(data.providers[0])
  p.usageLimits.checkedAt=new Date(now-31*m).toISOString()
  assert.equal(suggest(accounts([p],now)),undefined)
})
test('thresholds always use remaining quota',()=>{
  assert.deepEqual([0,10,11,25,26,100].map(tone),['danger','danger','warn','warn','ok','ok'])
})
test('no forecast for unknown, short or stationary observations',()=>{
  assert.deepEqual(sample([],34,NaN,reset),[])
  const p=sample([],34,now,reset)
  assert.equal(sample(p,34,now,reset),p)
  assert.equal(forecast(p,now),null)
  assert.equal(forecast(sample(sample(p,34,now+10*m,reset),34,now+20*m,reset),now+20*m),null)
})
test('forecast compares time to depletion with reset, rejects stale readings',()=>{
  const p=[60,70,80].reduce((s,n,i)=>sample(s,n,now-(2-i)*10*m,reset),[])
  assert.deepEqual(forecast(p,now),{eta:20*m,risk:true})
  assert.deepEqual(forecast(p,now+11*m),{eta:9*m,risk:true})
  assert.equal(forecast(p,now+31*m),null)
  assert.equal(forecast(p.map(v=>({...v,reset:now+5*m})),now).risk,false)
  assert.equal(sample(p,0,now+m,reset).length,1)
  assert.equal(sample(p,81,now+m,reset+60*m).length,1)
})
test('usage excludes duplicate reasoning and maintains pricing flag',()=>{
  assert.deepEqual(totals([{uncachedInput:2,output:6,reasoning:3,cacheRead:7,cacheWrite:1,costUsd:1,unpriced:true}]),
    {tokens:16,cache:8,input:2,output:6,cost:1,priced:true,unpriced:true})
})
test('compact quota follows the chat model and never guesses a shared pool',()=>{
  const row=accounts(data.providers,now)[2]
  assert.equal(compactQuota(row,'claude-sonnet-5-5').used,91)
  assert.equal(compactQuota(row,'gemini-4').used,29)
  assert.equal(compactQuota(row,null),null)
  assert.equal(compactQuota({...row,groups:row.groups.slice(0,1)},'claude'),null)
})
test('delayed observations keep the absolute forecast fixed',()=>{
  const points=[60,70,80].map((used,i)=>({used,at:now-(2-i)*10*m,reset:now+25*m}))
  assert.deepEqual(forecast(points,now+6*m),{eta:14*m,risk:true})
})
test('duration is localizable and never shows a negative reset',()=>{
  assert.equal(duration(-m),'—')
  assert.equal(duration(90*m),'1 ч 30 мин')
  assert.equal(duration(1500*m),'1 д 1 ч')
})

test('unknown model uses the tightest fresh window of a single group',()=>{
  const row={driver:'codex',groups:[{name:'Codex',windows:[{used:20,stale:false},{used:80,stale:false},{used:95,stale:false}]}]}
  assert.equal(compactQuota(row,'unknown-future-model-9000').used,95)
  row.groups[0].windows[0].stale=true
  assert.equal(compactQuota(row,'unknown-future-model-9000'),null)
})
test('missing and non-finite costs are unpriced and do not poison the total',()=>{
  const result=totals([{costUsd:null},{costUsd:NaN},{costUsd:1.25},{costUsd:2.5}])
  assert.equal(result.unpriced,true)
  assert.equal(result.cost,3.75)
})
test('window labels use localized durations and fall back to the supplied label',()=>{
  for(const [win,ru,en] of [[{windowDurationMins:300},'5ч','5h'],[{kind:'weekly'},'7д','7d'],
    [{windowDurationMins:90},'1ч 30м','1h 30m'],[{windowDurationMins:45},'45м','45m'],
    [{windowDurationMins:1500},'25ч','25h'],[{windowDurationMins:2160},'36ч','36h'],
    [{windowDurationMins:60},'1ч','1h'],[{windowDurationMins:1440},'1д','1d'],[{label:'custom'},'custom','custom']]) {
    assert.equal(shortWindowLabel(win,'ru'),ru)
    assert.equal(shortWindowLabel(win,'en'),en)
  }
})
test('reset time distinguishes local dates and handles invalid values',()=>{
  const base=new Date(2026,5,10,12,0).getTime()
  assert.equal(formatResetTime(new Date(2026,5,10,14,5).getTime(),'en',base),'14:05')
  assert.equal(formatResetTime(new Date(2026,5,11,14,5).getTime(),'en',base),'06-11 14:05')
  assert.equal(formatResetTime(new Date(2026,5,11,14,5).getTime(),'ru',base),'11.06 14:05')
  assert.equal(formatResetTime(NaN,'en',base),'—')
})
test('provider bar includes enabled providers, filters hidden and unavailable rows',()=>{
  const row=(driver,windows,status='enabled')=>({driver,name:driver,status,groups:[{name:driver,windows}]})
  const rows=[row('codex',[{key:'codex-5h',used:40},{key:'codex-weekly',kind:'weekly',used:60},{key:'extra',used:90}]),
    row('opencode',[{key:'custom',windowDurationMins:60,used:30}]),row('pi',[]),
    row('claudeAgent',[{key:'old',used:95,stale:true}]),row('hidden',[]),row('disabled',[],'disabled'),row('missing',[],'missing')]
  const items=providerBarItems(rows,['hidden'],true,'en')
  assert.deepEqual(items.map(x=>x.driver),['codex','opencode','pi','claudeAgent'])
  assert.deepEqual(items[0].windows.map(w=>w.shortLabel),['5h','7d'])
  assert.deepEqual(items[0].windows.map(w=>w.value),[40,60])
  assert.deepEqual(items[1].windows.map(w=>w.shortLabel),['1h'])
  for(const item of items.slice(2)) { assert.equal(item.stale,true); assert.deepEqual(item.windows,[]) }
})

test('partial pricing preserves known costs and identifies missing prices',()=>{
  const partial=totals([{costUsd:693.34,unpricedRecords:1},{costUsd:null}])
  assert.equal(partial.cost,693.34)
  assert.equal(partial.priced,true)
  assert.equal(partial.unpriced,true)
  assert.equal(totals([{costUsd:null}]).priced,false)
})

for (const [name,buckets,expected] of [
  ['missing', [{costUsd:5},{}], [5,true,true]],
  ['negative mixed', [{costUsd:5},{costUsd:-2}], [5,true,true]],
  ['negative only', [{costUsd:-1}], [0,false,true]],
  ['zero and null', [{costUsd:0},{costUsd:null}], [0,true,true]],
  ['zero', [{costUsd:0}], [0,true,false]],
  ['unpriced records', [{costUsd:5,unpricedRecords:1}], [5,true,true]],
  ['unpriced flag', [{costUsd:5,unpriced:true}], [5,true,true]],
  ['NaN', [{costUsd:NaN}], [0,false,true]]
]) test('pricing: '+name,()=>{
  const {cost,priced,unpriced}=totals(buckets)
  assert.deepEqual([cost,priced,unpriced],expected)
})

test('account labels are neutral and localized at display time',()=>{
  const windows=accounts(demo(now,'24h').providers,now).flatMap(row=>row.groups.flatMap(group=>group.windows))
  const five=windows.find(w=>w.label==='5h')
  const weekly=windows.find(w=>w.label==='7d')
  assert.ok(five && weekly)
  assert.equal(windowLabel(five,'ru'),'5 часов')
  assert.equal(windowLabel(weekly,'ru'),'7 дней')
  assert.equal(windowLabel(five,'en'),'5h')
  assert.equal(windowLabel(weekly,'zh'),'7d')
  assert.equal(windowLabel({label:'custom'},'ru'),'custom')
})


test('compact bar retains only eligible stale weekly snapshots', async()=>{
  const {deriveQuotas}=await import('../src/quotas.js')
  const five={key:'quota-5h',label:'5h',used:20,reset:now+60*m}
  const week={key:'quota-weekly',label:'7d',used:65,reset:now+7*1440*m}
  const row=(windows,checked=now-9*60*m)=>({id:'one',name:'one',driver:'codex',status:'enabled',live:true,checked,groups:[{name:'pool',windows}]})
  const bar=(r,used=false,lang='en')=>providerBarItems(deriveQuotas([r],now).rows,[],used,lang,now)[0]
  for(const [lang,short,weekly] of [['en','5h','7d'],['ru','5\u0447','7\u0434']]) {
    const item=bar(row([five,week]),false,lang)
    assert.equal(item.stale,true); assert.deepEqual(item.windows,[])
    assert.equal(item.worstRemaining,null)
    assert.equal(item.staleFallback.unknownShort,short)
    assert.deepEqual([item.staleFallback.weekly.shortLabel,item.staleFallback.weekly.remaining,item.staleFallback.weekly.value],[weekly,35,35])
    assert.equal(bar(row([five,week]),true,lang).staleFallback.weekly.value,65)
  }
  const multi={...row([five,week]),driver:'antigravity',groups:[{name:'Gemini',windows:[five,week]},{name:'Claude / GPT',windows:[{...week,key:'3p-weekly',used:85}]}]}
  assert.equal(bar(multi).staleFallback.weekly.group,'Claude / GPT')
  assert.equal(bar(multi).staleFallback.weekly.remaining,15)
  for(const w of [{...week,reset:now},{...week,freshnessReason:'expired-reset'},{...week,savedAt:now-10*60*m}]) {
    const input=row([five,w])
    if(w.freshnessReason) assert.equal(providerBarItems([{...input,asOf:now,groups:[{name:'pool',windows:[{...five,stale:true},{...w,stale:true}]}]}],[],false,'en',now)[0].staleFallback,null)
    else assert.equal(bar(input).staleFallback,null)
  }
  const partial=bar(row([{...five,reset:now},week],now))
  assert.equal(partial.stale,false); assert.equal(partial.unknownShort,'5h'); assert.deepEqual(partial.windows.map(w=>w.shortLabel),['7d']); assert.equal(partial.staleFallback,null)
  const fresh=bar(row([five,week],now))
  assert.equal(fresh.stale,false); assert.equal(fresh.unknownShort,null); assert.equal(fresh.staleFallback,null)
})
