import test from 'node:test'
import assert from 'node:assert/strict'
import {evaluateForecastAccuracy,forecast,recommendSwitch} from '../src/forecast.js'
import {minute as m} from '../src/model.js'

const points=(values,reset=120*m)=>values.map((used,i)=>({used,at:i*10*m,reset,group:'a'}))

test('ETA and quartile bounds count down from the same observed instant',()=>{
  const series=points([10,20,31,39,50])
  const estimate=forecast(series,40*m)
  assert.equal(estimate.eta,50*m)
  assert.equal(estimate.reliable,true)
  assert.equal(estimate.confidence,'high')
  assert.equal(estimate.uncertaintyReason,null)
  assert.ok(estimate.etaLow<estimate.eta && estimate.eta<estimate.etaHigh)
  const later=forecast(series,46*m,{details:true})
  for(const key of ['etaLow','eta','etaHigh']) assert.equal(later[key],estimate[key]-6*m)
  assert.ok(Object.keys(later).includes('etaLow'))
})

test('one outlier cannot drive the median rate or a false countdown',()=>{
  const expected=forecast(points([10,20,30,40,50]),40*m)
  const spike=forecast(points([10,20,39,40,50]),40*m)
  assert.equal(spike.rate,expected.rate)
  assert.equal(spike.eta,expected.eta)
  const jump=forecast(points([5,15,25,35,45,55,94]),60*m)
  assert.equal(jump.rate,expected.rate)
})

test('stopped spending suppresses risk while confirmed depletion stays locked',()=>{
  const idle=forecast(points([45,65,85,85]),30*m)
  assert.equal(idle.idle,true)
  assert.equal(idle.risk,false)
  assert.equal(idle.eta,null)
  for(const readings of [[100],[95,100,100],[105]]) {
    const locked=forecast(points(readings),(readings.length-1)*10*m)
    assert.equal(locked.depleted,true)
    assert.equal(locked.risk,true)
    assert.equal(locked.eta,0)
  }
})

test('only the latest continuous reset and group contribute to a forecast',()=>{
  for(const change of [{reset:150*m},{group:'b'},{used:1}]) {
    const series=points([10,20,30,40])
    Object.assign(series.at(-1),change)
    assert.equal(forecast(series,30*m),null)
    const last=series.at(-1)
    const fresh=[last,{...last,at:40*m,used:last.used+5},{...last,at:50*m,used:last.used+10}]
    assert.equal(forecast([...series.slice(0,-1),...fresh],50*m).rate,5/(10*m))
  }
})

test('high spread or missing data hides the ETA and both bounds',()=>{
  for(const [estimate,reason] of [
    [forecast(points([0,1,2,50,51,52]),50*m),'wide-spread'],
    [forecast(points([20,30,40],NaN),20*m),'incomplete'],
    [forecast(points([20,30,40]),20*m,{incompleteWeekly:true}),'incomplete'],
    [forecast(points([20,NaN,40]),20*m),'incomplete'],
    [forecast(points([100]),0,{incompleteWeekly:true}),'incomplete'],
    [forecast([{used:100,at:0,reset:120*m,group:'a',stale:true}],0),'incomplete'],
    [forecast([{used:100,at:0,reset:120*m,group:'a',verified:false}],0),'incomplete'],
    [forecast([{used:100,at:0,reset:120*m,group:'a',incomplete:true}],0),'incomplete'],
    [forecast([{used:100,at:0,reset:120*m,group:'a',complete:false}],0),'incomplete']
  ]) {
    assert.equal(estimate.uncertaintyReason,reason)
    assert.equal(estimate.reliable,false)
    assert.deepEqual([estimate.eta,estimate.etaLow,estimate.etaHigh],[null,null,null])
  }
})

const now=60*m
const row={name:'other',driver:'codex',checked:now,live:true,status:'enabled',groups:[
  {name:'pool',windows:[{key:'short',used:10,reset:now+m},{key:'weekly',used:40,reset:now+60*m}]}
]}
const options={now,currentDriver:'pi',currentModel:'m',compatibleModels:{codex:['m']}}

test('recommendations rank the tightest remaining quota with manual-only evidence',()=>{
  const worse={...row,name:'less',groups:[{name:'test',windows:[{used:50,reset:now+m}]}]}
  const candidate=recommendSwitch([worse,row],options)
  assert.deepEqual(candidate,{driver:'codex',account:'other',group:'pool',score:60,risk:false,compatible:true,
    rationale:{reason:'highest-minimum-remaining',remainingPercent:60,limitingWindow:'weekly',
      reset:now+60*m,checked:now,model:'m'},manualOnly:true})
  assert.equal(recommendSwitch([row],{now}).compatible,null)
  assert.equal(recommendSwitch([{...row,asOf:now}]).score,60)
  assert.equal(recommendSwitch([row]),null)
})

test('every required quota must be verified, fresh, complete and free of risk',()=>{
  for(const change of [{used:100},{used:75},{used:-1},{used:NaN},{stale:true},{verified:false},
    {reset:null},{reset:now},{checked:now-31*m},{savedAt:now},{sourceError:true},{prediction:{risk:true}},{incompleteWeekly:true}]) {
    const bad=structuredClone(row)
    Object.assign(bad.groups[0].windows[1],change)
    assert.equal(recommendSwitch([bad],options),null)
  }
  for(const change of [{live:false},{live:undefined},{status:'disabled'},{checked:null},{incompleteWeekly:true},
    {groups:[{...row.groups[0],incompleteWeekly:true}]},
    {groups:[{name:'pool',windows:[{key:'5h',kind:'5h',windowDurationMins:300,used:10,reset:now+m}]}]},
    {groups:[]}])
    assert.equal(recommendSwitch([{...row,...change}],options),null)
  assert.equal(recommendSwitch([row],{...options,currentDriver:'codex'}),null)
  assert.equal(recommendSwitch([row],{...options,compatibleModels:['other']}),null)
  assert.equal(recommendSwitch([row],{...options,compatibleModels:{codex:{pool:['other']}}}),null)
  assert.equal(recommendSwitch([],options),null)
})

test('cycle evaluation excludes outcomes and future samples from the estimate',()=>{
  const cycles=[
    {points:points([60,70,80,100]),now:20*m},
    {points:points([60,70,80,90]),now:20*m,actualDepletionAt:null},
    {points:points([10,20,30],60*m),actualDepletionAt:50*m},
    {points:points([20,21]),actualDepletionAt:null}
  ]
  // Estimates at 40 and 90 minutes miss the observed endpoints by 10 and 40 minutes.
  assert.deepEqual(evaluateForecastAccuracy(cycles),{
    cycles:4,maeMs:25*m,falseAlarms:1,missedDepletions:1,coverage:0.75
  })
  assert.deepEqual(evaluateForecastAccuracy([]),{
    cycles:0,maeMs:null,falseAlarms:0,missedDepletions:0,coverage:0
  })
})
