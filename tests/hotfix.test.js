import test from 'node:test'
import {buildSync} from 'esbuild'
import {getStored,setStored,subscribeStored,resetStorageCache} from '../src/storage.js'
import assert from 'node:assert/strict'
import {canonicalDriver,driverName,minute,suggest,tokens,totals} from '../src/model.js'
import {forecast} from '../src/forecast.js'
import {track} from '../src/tracking.js'
import {shouldCheckUpdates} from '../src/updates.js'
import {createHistoryStore,mergeHistoryBuckets,queryHistory,historyRangeStart,normalizeHistoryStore} from '../src/historyStore.js'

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

const adapter=buildSync({entryPoints:['./src/host'],format:'esm',bundle:true,write:false,platform:'node'}).outputFiles[0].text
const {buildUsageInput,adaptUsageView,isT3VersionMismatch,detectCapabilities}=
  await import('data:text/javascript;base64,'+Buffer.from(adapter).toString('base64'))

test('usage inputs are exact hourly windows or inclusive calendar days',()=>{
  const now=Date.parse('2026-03-29T11:02:03.456Z')
  const timeZone=Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC'
  const day=date=>new Date(date).toLocaleDateString('sv-SE',{timeZone})
  // Only the rolling 24h view uses instants, snapped to exact UTC hours (the hour in progress is included).
  assert.deepEqual(buildUsageInput('24h',now),{
    sinceDay:day(Date.parse('2026-03-28T12:00:00.000Z')),untilDay:day(now),timeZone,resolution:'hour',
    sinceTime:'2026-03-28T12:00:00.000Z',untilTime:'2026-03-29T12:00:00.000Z',provisional:true,maxStaleMs:300000
  })
  for(const days of [1,7,30,90]) {
    const start=new Date(now)
    start.setDate(start.getDate()-days+1)
    for(const range of days===1?['day']:days===7?['7d','week']:days===30?['30d','month']:['90d'])
      assert.deepEqual(buildUsageInput(range,now),{
        sinceDay:day(start),untilDay:day(now),timeZone,resolution:'day',provisional:true,maxStaleMs:300000
      },range)
  }
})

test('usage inputs are stable within an hour and never contain shifting instants',()=>{
  const hour=Date.parse('2026-12-16T21:00:00.000Z')
  for(const range of ['day','week','month','24h','7d','30d','90d','nonsense']) {
    const first=buildUsageInput(range,hour+42*60000+3000)
    for(const offset of [0,1,5008,42*60000+8000,42*60000+13000,3599999]) assert.deepEqual(buildUsageInput(range,hour+offset),first,range)
    for(const key of ['sinceTime','untilTime']) if(first[key]) assert.match(first[key],/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/)
    assert.equal(first.resolution,range==='24h'?'hour':'day',range)
  }
  const next=buildUsageInput('24h',hour+3600000+1)
  assert.equal(next.untilTime,'2026-12-16T23:00:00.000Z')
  assert.equal(Date.parse(next.untilTime)-Date.parse(next.sinceTime),86400000)
})

test('calendar requests always cover the first day queryHistory reads',()=>{
  for(const at of ['2026-01-31T12:00:00Z','2026-03-31T09:00:00Z','2026-05-31T23:30:00Z','2026-12-16T12:00:00Z','2026-02-01T00:30:00Z']) {
    const now=Date.parse(at)
    for(const range of ['day','week','month','7d','30d','90d']) {
      const input=buildUsageInput(range,now)
      assert.ok(input.sinceDay<=historyRangeStart(range,input.untilDay),range+' '+at)
    }
  }
})

test('switching ranges repeatedly never adds up History tokens or cost',()=>{
  const base=Date.parse('2026-12-16T21:42:03.250Z')
  // A faithful stand-in for T3: hour buckets start at sinceTime, day buckets at each calendar day.
  const t3=input=>{
    const buckets=[]
    if(input.resolution==='hour') {
      for(let at=Date.parse(input.sinceTime);at<Date.parse(input.untilTime);at+=3600000)
        buckets.push({provider:'codex',model:'m',day:new Date(at).toISOString().slice(0,10),hourStart:new Date(at).toISOString(),output:100,costUsd:1,costSource:'reported'})
    } else {
      for(let d=Date.parse(input.sinceDay);d<=Date.parse(input.untilDay);d+=86400000)
        buckets.push({provider:'codex',model:'m',day:new Date(d).toISOString().slice(0,10),output:2400,costUsd:24,costSource:'reported'})
    }
    return buckets
  }
  let store=createHistoryStore()
  let n=0
  const view=(range,now)=>{
    const input=buildUsageInput(range,now)
    store=mergeHistoryBuckets(store,t3(input),{observedAt:now})
    return queryHistory(store,{range,now,timeZone:'UTC'}).totals
  }
  const first=view('day',base)
  const seen={day:[first.tokens,first.totalCostUsd]}
  for(let cycle=0;cycle<6;cycle++) for(const range of ['24h','7d','30d','day','90d','week','month','day']) {
    const totals=view(range,base+(++n)*5000)
    seen[range]??=[totals.tokens,totals.totalCostUsd]
    assert.deepEqual([totals.tokens,totals.totalCostUsd],seen[range],range+' #'+cycle)
  }
  assert.equal(queryHistory(store,{range:'day',now:base,timeZone:'UTC'}).totals.tokens,2400)
  assert.ok(seen['30d'][0]>=seen.day[0])
  assert.ok(seen['7d'][0]>=seen.day[0])
  const hourly=store.entries.filter(e=>e.hourStart)
  assert.ok(hourly.length<=25)
  for(const e of hourly) assert.match(e.hourStart,/:00:00\.000Z$/)
})

test('a journal corrupted by shifting sub-hour readings is repaired on load',()=>{
  const at=Date.parse('2026-12-16T21:42:13.000Z')
  const entry=(hourStart,observedAt)=>({environmentId:'default',provider:'codex',day:'2026-12-16',hourStart,model:'m',
    observedAt,freshness:'observed',uncachedInput:0,cacheRead:0,cacheWrite:0,output:275,reasoningTokens:0,
    reasoningIncludedInOutput:true,reportedCostUsd:275.46,estimatedCostUsd:null,unpriced:false})
  const corrupted={...createHistoryStore(),entries:[
    entry('2026-12-16T21:42:03.000Z',at-10000),entry('2026-12-16T21:42:08.000Z',at-5000),entry('2026-12-16T21:42:13.000Z',at)]}
  assert.equal(queryHistory(corrupted,{range:'24h',now:at+60000}).totals.tokens,275)
  const healed=normalizeHistoryStore(corrupted)
  assert.equal(healed.entries.length,1)
  assert.equal(healed.entries[0].hourStart,'2026-12-16T21:00:00.000Z')
  assert.equal(normalizeHistoryStore(healed),healed)
  assert.equal(corrupted.entries.length,3)
})

test('T3 usage selects the current environment, flattens native totals and respects access',()=>{
  const bucket={provider:'codex',model:'test',day:'2026-12-01',totals:{
    uncachedInputTokens:9,cachedInputTokens:4,cacheCreationTokens:1,outputTokens:6,reasoningTokens:3
  },costUsd:1,unpricedRecords:1}
  const env=(environmentId,buckets,extra)=>({environmentId,isConnected:true,canReadDiagnostics:true,summary:{buckets},...extra})
  const view={environments:[env('a',[bucket]),env('b',[{...bucket},{output:5}]),
    env('off',[{output:90}],{isConnected:false}),env('blocked',[{output:80}],{canReadDiagnostics:false})]}
  const result=adaptUsageView(view,'a')
  assert.equal(result.status,'ready')
  assert.deepEqual(totals(result.summary.buckets),{tokens:20,input:9,output:6,cache:5,cost:1,priced:true,unpriced:true})
  for(const id of ['other','off']) {
    assert.deepEqual(adaptUsageView(view,id),{status:'unavailable',summary:{buckets:[]}})
    assert.deepEqual(adaptUsageView({...view,isPending:true},id),{status:'loading',summary:{buckets:[]}})
  }
  for(const id of [null,undefined,'all']) assert.equal(totals(adaptUsageView(view,id).summary.buckets).tokens,25)
  const source=(id,n,readAt)=>({canReadDiagnostics:true,isConnected:true,summary:{
    readAt,sources:[{fingerprint:{provider:'codex',physicalSourceId:id}}],
    buckets:[{...bucket,totals:{outputTokens:n}}]
  }})
  const mirrored={environments:[source('shared',4,'2026-01-01'),source('shared',8,'2026-01-02'),source('distinct',8,'2026-01-01')]}
  assert.equal(totals(adaptUsageView(mirrored,'all').summary.buckets).tokens,16)
  assert.deepEqual(adaptUsageView(view,'blocked'),{status:'unavailable',summary:{buckets:[]}})
  for(const missing of [null,{}, {canReadDiagnostics:false,summary:{buckets:[bucket]}}])
    assert.equal(adaptUsageView(missing,'a').status,'unavailable')
  assert.equal(adaptUsageView({isPending:true},'a').status,'loading')
  assert.equal(adaptUsageView({environmentId:'b',summary:{buckets:[bucket]}},'a').status,'unavailable')
  assert.equal(adaptUsageView({summary:{buckets:[bucket]}},'a').status,'ready')
  assert.equal(adaptUsageView({environments:[],summary:{buckets:[bucket]}},'a').status,'unavailable')
  assert.equal(adaptUsageView({summary:{buckets:[]}},null).status,'ready')
})

test('native capability and version checks tolerate absent inputs',()=>{
  assert.deepEqual(detectCapabilities({hasProvidersMap:true,hasUsageView:true}),{
    mode:'custom-frontend',hasStorage:false,hasUsageHistory:true,hasProvidersMap:true,
    hasSecondaryWindow:false,builtForT3Version:null,runningT3Version:null
  })
  assert.deepEqual(isT3VersionMismatch('0.1.17','0.1.18'),{builtFor:'0.1.17',running:'0.1.18'})
  assert.deepEqual(isT3VersionMismatch('0.1.18','0.1.17'),{builtFor:'0.1.18',running:'0.1.17'})
  for(const v of ['0.1.18','v0.1.18','',null,42,'invalid']) assert.equal(isT3VersionMismatch('0.1.18',v),null)
  for(const built of ['',null,'invalid']) assert.equal(isT3VersionMismatch(built,'0.1.18'),null)
})

test('inaccessible storage still supports reactive, stable in-memory snapshots',()=>{
  resetStorageCache()
  let calls=0
  const unsubscribe=subscribeStored('test',()=>calls++)
  setStored('test',{n:1})
  const value=getStored('test')
  setStored('test',{n:1})
  assert.equal(getStored('test'),value)
  assert.deepEqual(value,{n:1})
  assert.equal(calls,1)
  unsubscribe()
  resetStorageCache()
  assert.equal(getStored('test',null),null)
})
