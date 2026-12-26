import test from 'node:test'
import assert from 'node:assert/strict'
import {TABS,WIDGET_CATALOG,GRID_PRESETS,normalizeLayout,applyPreset,toggleWidget,moveWidget,resizeWidget,resetLayout,activeSubscriptions,orderDepletionFirst} from '../src/grid.js'

test('presets establish visible widgets and order, retaining the full catalog',()=>{
  assert.deepEqual(TABS,['overview','accounts','history','agents','report'])
  for(const [name,ids] of Object.entries(GRID_PRESETS)) {
    const layout=applyPreset(name)
    assert.deepEqual(layout.filter(item=>item.visible).map(item=>item.id),ids)
    assert.equal(layout.length,WIDGET_CATALOG.length)
  }
  assert.deepEqual(applyPreset('unknown'),resetLayout())
})

test('layout controls are immutable, bounded and support cycling sizes',()=>{
  const original=resetLayout(), snapshot=structuredClone(original)
  const moved=moveWidget(original,'quotas',-1)
  assert.equal(moved[0].id,'quotas')
  assert.deepEqual(moveWidget(original,'depletion',-1),original)
  assert.deepEqual(moveWidget(original,'unknown',1),original)
  assert.equal(toggleWidget(original,'context').find(item=>item.id==='context').visible,false)
  assert.equal(toggleWidget(toggleWidget(original,'context'),'context').find(item=>item.id==='context').visible,true)
  assert.equal(resizeWidget(original,'context').find(item=>item.id==='context').size,'md')
  assert.equal(resizeWidget(original,'context','lg').find(item=>item.id==='context').size,'lg')
  assert.equal(resizeWidget(resizeWidget(original,'context','lg'),'context').find(item=>item.id==='context').size,'sm')
  assert.deepEqual(resizeWidget(original,'context','bad'),original)
  assert.deepEqual(original,snapshot)
  assert.deepEqual(resetLayout(),applyPreset('default'))
})

test('corrupt saved layouts are sanitized deterministically',()=>{
  const layout=normalizeLayout([{id:'context',visible:false,size:'bad'},null,{id:'missing'},
    {id:'context',visible:true,size:'lg'},{id:'quotas',visible:'yes',size:'sm'}])
  assert.deepEqual(layout.slice(0,2),[{id:'context',visible:false,size:'sm'},{id:'quotas',visible:true,size:'sm'}])
  assert.equal(new Set(layout.map(item=>item.id)).size,WIDGET_CATALOG.length)
  assert.deepEqual(normalizeLayout(null,'compact'),applyPreset('compact'))
})

test('subscriptions follow visible widgets and the active tab',()=>{
  let layout=applyPreset('spending')
  assert.deepEqual(activeSubscriptions(layout,'overview'),new Set(['history','quotas','context']))
  layout=toggleWidget(layout,'history-summary')
  assert.equal(activeSubscriptions(layout,'overview').has('history'),false)
  for(const item of layout.filter(item=>item.visible)) layout=toggleWidget(layout,item.id)
  assert.deepEqual(activeSubscriptions(layout,'overview'),new Set())
  assert.deepEqual(activeSubscriptions(layout,'agents'),new Set(['agents']))
  assert.deepEqual(activeSubscriptions(layout,'history'),new Set(['history']))
  assert.deepEqual(activeSubscriptions(layout,'accounts'),new Set(['quotas']))
  assert.deepEqual(activeSubscriptions(layout,'report'),new Set(['history']))
  assert.deepEqual(activeSubscriptions(layout,'closed'),new Set())
})

test('quota rows prioritize reliable depletion then reset and flag partial coverage',()=>{
  const rows=[
    {id:'late',groups:[{windows:[{reset:30}]}]},
    {id:'stale',groups:[{windows:[{stale:true,reset:1,prediction:{reliable:true,eta:1}}]}]},
    {id:'early',groups:[{windows:[{reset:20,prediction:{reliable:true,eta:5}}]}]},
    {id:'reset',groups:[{windows:[{reset:10,prediction:{reliable:false,eta:1}}]}]},
    {id:'partial',groups:[{incompleteWeekly:true,windows:[{reset:2}]}]}
  ]
  const copy=structuredClone(rows), result=orderDepletionFirst(rows)
  assert.deepEqual(result.map(row=>row.id),['early','reset','late','stale','partial'])
  assert.equal(result.find(row=>row.id==='stale').partialCoverage,true)
  assert.equal(result.find(row=>row.id==='partial').partialCoverage,true)
  assert.equal(result[0].partialCoverage,false)
  assert.deepEqual(rows,copy)
})
