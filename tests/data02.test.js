import test from 'node:test'
import assert from 'node:assert/strict'
import {
  accounts,compactQuota,DEFAULT_COLOR_THRESHOLDS,formatAge,hasMissingExpectedWeekly,
  minute,normalizeColorThresholds,providerBarItems,shortWindowLabel,suggest,tone,
  windowFreshness,windowLabel
} from '../src/model.js'
import {deriveQuotas} from '../src/quotas.js'

const now=Date.UTC(2026,11,16,12)
const soon=now+60*minute, later=now+120*minute
const five={key:'quota-5h',used:5,reset:later}
const week={key:'quota-weekly',used:10,reset:soon}
const row=(windows,driver='codex')=>({
  id:'one',driver,status:'enabled',live:true,checked:now,groups:[{name:'pool',windows}]
})
const account=(driver,windows)=>accounts([{
  driver,instanceId:'one',usageLimits:{checkedAt:new Date(now).toISOString(),windows}
}],now)[0]

test('the strictest limit wins in either order, then the nearest finite reset',()=>{
  for (const [a,b,expected] of [[100,0,five],[0,100,week],[30,30,week]]) {
    const wins=[{...five,used:a},{...week,used:b}]
    for (const order of [wins,[...wins].reverse()]) {
      assert.equal(compactQuota(row(order)).key,expected.key)
      assert.equal(providerBarItems([row(order)])[0].worstRemaining,100-Math.max(a,b))
    }
  }
  const wins=[{...week,reset:NaN},{...week,reset:later},week,{...week,reset:null}]
  assert.equal(compactQuota(row(wins)).reset,soon)
  assert.equal(providerBarItems(wins.map(w=>row([w])))[0].windows[0].reset,soon)
})

test('missing weeks are audited per group and driver, including partial replies',()=>{
  for (const driver of ['codex','claudeAgent','claude','antigravity','opencode']) {
    const r=row([five],driver)
    const missing=driver!=='opencode'
    assert.equal(hasMissingExpectedWeekly(r,r.groups[0]),missing)
    const {rows}=deriveQuotas([r],now)
    assert.equal(rows[0].groups[0].incompleteWeekly,missing)
    assert.equal(providerBarItems([...rows,row([week],driver)])[0].incompleteWeekly,missing)
    assert.equal(suggest(rows)===undefined,missing)
    r.groups[0].incomplete=true
    assert.equal(suggest([r]),undefined)
  }
  const carried=deriveQuotas([row([five,{...week,savedAt:now-5*minute}])],now)
  assert.equal(providerBarItems(carried.rows)[0].incompleteWeekly,true)
  assert.equal(suggest(carried.rows),undefined)
})

test('advice rejects expired, stale and risky readings, even on the less used limit',()=>{
  for (const issue of [{reset:now},{stale:true},{prediction:{risk:true}}]) {
    assert.equal(suggest([row([{...five,...issue},week])],now),undefined)
  }
  assert.equal(suggest([row([five,week])],now).score,90)
  assert.equal(suggest(deriveQuotas([row([five,week])],soon).rows),undefined)
})

test('Claude weekly labels retain the model from IDs, labels and explicit metadata',()=>{
  const r=account('claudeAgent',[
    {id:'claude-sonnet-weekly',usedPercent:15,windowDurationMins:10080},
    {id:'other',label:'Weekly (Opus)',usedPercent:10},
    {id:'third',kind:'weekly',model:'haiku',usedPercent:25},
    {id:'fourth',kind:'weekly',models:['claude-sonnet-5'],usedPercent:35}
  ])
  const wins=r.groups[0].windows
  assert.deepEqual(wins.map(w=>windowLabel(w)),['Weekly · Sonnet','Weekly · Opus','Weekly · Haiku','Weekly · Sonnet'])
  assert.equal(shortWindowLabel(wins[0]),'7d · Sonnet')
  assert.equal(shortWindowLabel(wins[1],'ru'),'7д · Opus')
  assert.equal(windowLabel(wins[2],'ru'),'7 дней · Haiku')
  assert.equal(providerBarItems([r])[0].windows[0].shortLabel,'7d · Sonnet')
  const unnamed=account('claude',[
    {kind:'weekly',model:'Opus',usedPercent:12},
    {kind:'weekly',models:['Sonnet'],usedPercent:10}
  ])
  assert.deepEqual(unnamed.groups[0].windows.map(w=>windowLabel(w)),['Weekly · Opus','Weekly · Sonnet'])
})

test('shared limits merge unique model names only within the same pool and unit',()=>{
  const base={kind:'weekly',windowDurationMins:10080,usedPercent:25,resetsAt:new Date(soon).toISOString()}
  const r=account('antigravity',[
    {...base,id:'3p-a',model:'Z'},
    {...base,id:'3p-a',models:['A','Z','A',null]},
    {...base,id:'3p-b',model:'B'},
    {...base,id:'3p-c',model:'C',unit:'requests'},
    {...base,id:'3p-d',model:'D',resetsAt:new Date(later).toISOString()},
    {...base,id:'gemini-a',model:'E'}
  ])
  const [third,gemini]=r.groups
  assert.deepEqual(third.windows.map(w=>w.models),[['A','B','Z'],['C'],['D']])
  assert.deepEqual(third.windows.map(w=>w.unit),['percent','requests','percent'])
  assert.deepEqual(gemini.windows[0].models,['E'])
})

test('color settings are display-only and invalid pairs fall back together',()=>{
  const custom={warn:95,danger:1}
  assert.deepEqual(normalizeColorThresholds(custom),custom)
  assert.deepEqual([1,2,95,96].map(v=>tone(v,custom)),['danger','warn','warn','ok'])
  assert.deepEqual(DEFAULT_COLOR_THRESHOLDS,{warn:25,danger:10})
  for (const bad of [null,{},0,{danger:1,warn:96},{danger:0,warn:40},{danger:1,warn:1},
    {danger:5,warn:3},{danger:NaN,warn:35},{danger:1,warn:Infinity},{danger:'3',warn:40}]) {
    assert.deepEqual(normalizeColorThresholds(bad),DEFAULT_COLOR_THRESHOLDS)
    assert.equal(tone(10,bad),'danger')
  }
  assert.equal(suggest([row([five,week])],now).score,90)
})

test('freshness uses the actual sample time and excludes stale samples from forecasts',()=>{
  for (const [extra,checked,reason,ageMs] of [
    [{},now-30*minute,'ok',30*minute],
    [{},now-31*minute,'aged',31*minute],
    [{reset:now},now,'expired-reset',0],
    [{sourceError:true},now,'source-error',0],
    [{},undefined,'missing-timestamp',null],
    [{savedAt:now-5*minute},now,'carried',5*minute]
  ]) {
    const win={...week,...extra}
    const stale=reason!=='ok'
    assert.deepEqual(windowFreshness(win,checked,now),{stale,reason,ageMs})
    const {rows,samples}=deriveQuotas([{...row([win]),checked}],now)
    const w=rows[0].groups[0].windows[0]
    assert.deepEqual([w.stale,w.freshnessReason,w.ageMs,w.prediction],[stale,reason,ageMs,null])
    assert.equal(samples.size,stale?0:1)
  }
})

test('age strings use whole minutes, hours and days',()=>{
  const ages=[minute-1,5*minute,120*minute,1440*minute]
  assert.deepEqual(ages.map(ms=>formatAge(ms)),['<1m','5m ago','2h ago','1d ago'])
  assert.deepEqual(ages.map(ms=>formatAge(ms,'ru')),['<1 мин','5 мин назад','2 ч назад','1 д назад'])
  assert.deepEqual(ages.map(ms=>formatAge(ms,'zh')),['<1分钟','5分钟前','2小时前','1天前'])
  assert.equal(formatAge(null),'—')
})

test('forecasts never reuse samples across a new login or environment',()=>{
  const read=(offset,previous,scope={})=>{
    const checked=now+offset*minute
    const r={...row([{...week,used:60+offset}]),checked,environmentId:'env',...scope}
    return deriveQuotas([r],checked,previous)
  }
  const prior=read(10,read(0).samples).samples
  const current=read(20,prior,{loginGen:1})
  assert.equal(current.rows[0].groups[0].windows[0].prediction.risk,true)
  for (const scope of [{loginGen:2},{environmentId:'other'}]) {
    const {rows,samples}=read(20,prior,scope)
    assert.equal(rows[0].groups[0].windows[0].prediction,null)
    assert.equal([...samples.values()][0].length,1)
  }
})
