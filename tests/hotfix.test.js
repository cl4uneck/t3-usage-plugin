import test from 'node:test'
import assert from 'node:assert/strict'
import {canonicalDriver,driverName,minute,suggest,tokens,totals} from '../src/model.js'
import {forecast} from '../src/forecast.js'
import {track} from '../src/tracking.js'
import {shouldCheckUpdates} from '../src/updates.js'

test('projected depletion blocks a recommendation until the reading expires or resets',()=>{
  const now=100*minute, reset=now+60*minute
  const points=[{at:now-30*minute,used:20,reset},{at:now-20*minute,used:50,reset},{at:now-15*minute,used:80,reset}]
  const prediction=forecast(points,now)
  assert.equal(prediction.depleted,true)
  assert.equal(prediction.eta,0)
  assert.equal(prediction.risk,true)
  assert.equal(suggest([{name:'account',groups:[{name:'quota',windows:[{used:80,prediction}]}]}]),undefined)
  assert.equal(forecast(points,now+16*minute),null)
  assert.equal(forecast(points.map(p=>({...p,reset:now})),now),null)
})

test('transient absence preserves snapshots and a stale post-wait reading cannot restore live state',()=>{
  const now=Date.UTC(2026,0,1), provider={instanceId:'x',driver:'codex',usageLimits:{checkedAt:new Date(now).toISOString(),windows:[{id:'x',usedPercent:10}]}}
  const first=track([], [provider],now)
  assert.deepEqual(track(first.cache,null,now+minute).cache,first.cache)
  const missing=track(first.cache,[],now+10*minute)
  assert.equal(missing.cache[0].waitSince,now+10*minute)
  const stale={...provider,usageLimits:{...provider.usageLimits,checkedAt:new Date(now+5*minute).toISOString()}}
  assert.equal(track(missing.cache,[stale],now+11*minute).rows[0].live,false)
})

test('unpriced zero, free zero, and mixed prices remain distinct',()=>{
  assert.deepEqual([totals([{costUsd:0,unpriced:true}]).priced,totals([{costUsd:0,unpriced:true}]).unpriced],[false,true])
  assert.deepEqual([totals([{costUsd:0}]).priced,totals([{costUsd:0}]).unpriced],[true,false])
  const mixed=totals([{costUsd:5,unpricedRecords:1}])
  assert.deepEqual([mixed.cost,mixed.priced,mixed.unpriced],[5,true,true])
})

test('aliases, token sanitization, names and future update timestamps',()=>{
  assert.equal(canonicalDriver('claude'),canonicalDriver('claudeAgent'))
  assert.equal(driverName('cursor'),'Cursor')
  assert.equal(tokens({uncachedInput:-4,cacheRead:Infinity,cacheWrite:2,output:3}),5)
  assert.equal(shouldCheckUpdates({checkedAt:1000+6*minute},1000),true)
})


test('disabled and missing statuses survive unavailable providers, including legacy cache',()=>{
  const now=Date.UTC(2026,0,1), provider={instanceId:'x',driver:'codex',enabled:false}
  const disabled=track([], [provider],now)
  assert.equal(track(disabled.cache,null,now+minute).rows[0].status,'disabled')
  const legacy=disabled.cache.map(({status,...entry})=>entry)
  assert.equal(track(legacy,null,now+minute).rows[0].status,'disabled')
  const missing=track(disabled.cache,[],now+minute)
  assert.equal(track(missing.cache,null,now+2*minute).rows[0].status,'missing')
})

test('forecast remains continuous until depletion and totals exclude negative values',()=>{
  const reset=120*minute, points=[{at:0,used:0,reset},{at:10*minute,used:20,reset},{at:20*minute,used:40,reset}]
  for(const age of [11,15,18]) assert.equal(forecast(points,(20+age)*minute).risk,true)
  const result=totals([{uncachedInput:-1,output:-2,cacheRead:-3,cacheWrite:4},{uncachedInput:5,output:6,cacheRead:7,cacheWrite:-8}])
  assert.deepEqual([result.input,result.output,result.cache,result.tokens],[5,6,11,22])
})
