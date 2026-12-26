import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {
  HISTORY_SCHEMA, DEFAULT_RETENTION_DAYS, historyStorageKey, createHistoryStore, pruneHistory,
  mergeHistoryBuckets, exportHistoryJson, restoreHistoryJson, exportHistoryCsv, queryHistory,
  containsPiiOrPath, normalizeHistoryStore
} from '../src/historyStore.js'

const now = Date.parse('2026-12-16T12:00:00Z') // Wednesday
const dayMs = 86400000
const iso = time => new Date(time).toISOString()
const bucket = (patch = {}) => ({provider:'codex',model:'m',day:'2026-12-16',uncachedInput:10,...patch})
const hour = (time,patch) => bucket({day:iso(time).slice(0,10),hourStart:iso(time),...patch})
const journal = (...buckets) => mergeHistoryBuckets(createHistoryStore(),buckets,{observedAt:now})

test('history core is independent of storage, rendering, networking and quota snapshots',()=>{
  const source = readFileSync(new URL('../src/historyStore.js',import.meta.url),'utf8')
  assert.doesNotMatch(source,/\b(?:react|window|document|localStorage|fetch|XMLHttpRequest|WebSocket|EventSource|host)\b/i)
  assert.equal(HISTORY_SCHEMA,1)
  assert.equal(DEFAULT_RETENTION_DAYS,90)
  assert.equal(historyStorageKey(''),'history-v1-default')
  assert.equal(historyStorageKey('env'),'history-v1-env')
  assert.deepEqual(createHistoryStore(),{schema:1,environmentId:'default',retentionDays:90,entries:[],updatedAt:null})
})

test('retention uses exact UTC instants, includes the cutoff and leaves the input untouched',()=>{
  const older = now - 90*dayMs
  const original = journal(hour(older-1),hour(older),hour(now-30*dayMs),hour(now-7*dayMs),hour(now))
  assert.equal(original.entries.length,4)
  const copy = structuredClone(original)
  for (const [days,expected] of [[30,3],[7,2],[1,2],[400,4]]) {
    const pruned = pruneHistory(original,now,days)
    assert.equal(pruned.entries.length,expected)
    assert.equal(pruned.retentionDays,Math.min(365,Math.max(7,days)))
  }
  assert.deepEqual(original,copy)
  const midnight = Date.parse('2026-03-15T00:00:00Z')
  const boundary = mergeHistoryBuckets(createHistoryStore({retentionDays:7}),[
    bucket({day:'2026-03-08',model:'daily'}),
    bucket({day:'2026-03-07',hourStart:'2026-03-07T19:00:00-05:00'}),
    bucket({day:'2026-03-08',hourStart:'2026-03-08T00:59:59+01:00'})
  ],{observedAt:midnight})
  assert.equal(boundary.entries.length,2)
  assert.equal(pruneHistory(boundary,midnight+1).entries.length,0)
})

test('merge replaces repeated measurements and keeps explicit dimensions and environments distinct',()=>{
  const base = bucket({accountId:'a',threadId:'t',projectId:'p'})
  const original = journal(base)
  const buckets = [base,{...base,output:2},...['provider','model','projectId','threadId','accountId'].map(k=>({...base,[k]:'other'})),
    {...base,environmentId:'remote'},bucket({inferred:true,accountId:'guess',projectId:'x',threadId:'y',instanceId:'wrong'})]
  const merged = mergeHistoryBuckets(original,buckets,{observedAt:now+1})
  assert.equal(original.entries[0].output,0)
  assert.equal(merged.entries.length,7)
  assert.equal(merged.entries[0].output,2)
  for (const field of ['accountId','projectId','threadId','instanceId']) assert.ok(!(field in merged.entries.at(-1)))
  assert.deepEqual(mergeHistoryBuckets(merged,buckets,{observedAt:now+1}),merged)
  assert.equal(mergeHistoryBuckets(merged,[base],{observedAt:now}).entries[0].output,2)
  assert.equal(mergeHistoryBuckets(merged,[base],{environmentId:'remote',observedAt:now}),merged)
})

test('JSON and CSV project only journal fields, including inside rates',()=>{
  const forbidden = ['email','token','apiKey','secret','password','authorization','cookie','homePath','resolvedHomePath','sourcePath']
  const privateFields = Object.fromEntries(forbidden.map(k=>[k,'private-value']))
  const store = journal(bucket({...privateFields,costRate:{input:2,...privateFields}}))
  assert.doesNotMatch(JSON.stringify(store),/private-value/)
  Object.assign(store,privateFields)
  Object.assign(store.entries[0],privateFields,{permissions:{read:true},
    projectId:'D:\\private-value',threadId:'/private-value/work',accountId:'private-value@example.invalid'})
  Object.assign(store.entries[0].costRate,privateFields)
  const json = exportHistoryJson(store,{now})
  const data = JSON.parse(json)
  assert.deepEqual(Object.keys(data),['schema','exportedAt','environmentId','retentionDays','entries'])
  assert.equal(data.exportedAt,now)
  assert.deepEqual(data.entries[0].costRate,{input:2})
  for (const text of [json,exportHistoryCsv(store)]) assert.doesNotMatch(text,/private-value|permissions/)
  for (const key of forbidden) assert.ok(!json.includes('"'+key+'"'))
})

test('restore validates the whole backup before writing, including expired rows and individual environments',()=>{
  const current = journal(bucket({model:'local'}))
  const copy = structuredClone(current)
  const backup = JSON.parse(exportHistoryJson(journal(bucket(),bucket({model:'second'})),{now}))
  const reject = (raw,expected) => {
    const result = restoreHistoryJson(current,raw,{now})
    assert.equal(result.ok,false)
    if (expected) assert.equal(result.error,expected)
    assert.equal(result.store,current)
    assert.deepEqual(current,copy)
  }
  for (const raw of ['{','null','[]',null,'{"schema":2}']) reject(raw)
  for (const patch of [{entries:{}},{exportedAt:null},{retentionDays:6},{retentionDays:366},{schema:'1'}])
    reject(JSON.stringify({...backup,...patch}))
  reject(JSON.stringify({...backup,environmentId:'other'}),'ENVIRONMENT_MISMATCH')
  const [a,b] = backup.entries
  const corrupt = patch => JSON.stringify({...backup,entries:[a,{...b,...patch}]})
  reject(corrupt({environmentId:'remote'}),'ENVIRONMENT_MISMATCH')
  for (const patch of [
    {provider:''},{day:'2026-02-30'},{model:{}},{accountId:3},{hourStart:'nonsense'},{observedAt:null},
    {uncachedInput:-1,day:'2020-01-01'},{output:'1'},{output:2.5},{cacheRead:2**53},{cacheWrite:null},
    {reasoningIncludedInOutput:false},{reasoningTokens:1},{reportedCostUsd:-1},{estimatedCostUsd:'0'},
    {costRate:{input:-1}},{unpriced:'false'}
  ]) reject(corrupt(patch),'INVALID_ENTRY')
  reject(JSON.stringify(backup).replace('"observedAt":'+now,'"observedAt":1e500'),'INVALID_ENTRY')
})

test('restore is idempotent, respects local retention and cannot grant access or promote freshness',()=>{
  const source = journal(bucket({accountId:'a'}),hour(now-8*dayMs))
  const backup = JSON.parse(exportHistoryJson(source,{now}))
  Object.assign(backup.entries[0],{canReadDiagnostics:true,freshness:'live',restored:false})
  const raw = JSON.stringify(backup)
  const local = createHistoryStore({retentionDays:7})
  const result = restoreHistoryJson(local,raw,{now})
  assert.equal(result.ok,true)
  assert.equal(result.store.entries.length,1)
  const [entry] = result.store.entries
  assert.equal(entry.restored,true)
  assert.equal(entry.freshness,'historical')
  assert.ok(!('canReadDiagnostics' in entry))
  assert.deepEqual(restoreHistoryJson(result.store,raw,{now}),result)
  assert.equal(local.entries.length,0)
})

test('restoring older observations preserves newer local counts and never assigns inferred accounts',()=>{
  const backup = JSON.parse(exportHistoryJson(journal(bucket(),bucket({model:'new',accountId:'guess'})),{now}))
  backup.entries[1].inferred = true
  const newer = mergeHistoryBuckets(createHistoryStore(),[bucket({output:5})],{observedAt:now+1})
  const result = restoreHistoryJson(newer,JSON.stringify(backup),{now:now+2})
  assert.equal(result.ok,true)
  assert.equal(result.store.entries[0].output,5)
  assert.equal(result.store.entries[1].accountId,undefined)
  assert.equal(queryHistory(result.store,{now,groupBy:'account'}).coverage.unattributedTokens,25)
})

test('CSV uses CRLF, quotes special cells, neutralizes formulas and counts reasoning once',()=>{
  const store = journal(bucket({model:'=one,"two"\nthree',provider:'+provider',accountId:'@account',threadId:'-chat',
    projectId:'\tproject',output:5,reasoningTokens:3,costSource:'reported',costUsd:1}),bucket({model:'\rmodel'}))
  const csv = exportHistoryCsv(store)
  assert.equal(csv.split('\r\n')[0],'day,hour_start,environment,provider,model,project,thread,account,uncached_input,cache_read,cache_write,output,reasoning_in_output,total_tokens,reported_cost_usd,estimated_cost_usd,unpriced,freshness')
  assert.ok(csv.includes(",'+provider,\"'=one,\"\"two\"\"\nthree\",'\tproject,'-chat,'@account,10,0,0,5,3,15,1,,false,observed\r\n"))
  assert.ok(csv.includes(",\"'\rmodel\","))
  assert.ok(csv.endsWith('\r\n'))
})

test('calendar periods and prototype ranges use bucket times, exclude future data and sort chronologically',()=>{
  const store = journal(...[-1,0,1,2,3,6,7,15,16,29,30,89,90].map(days=>hour(now-days*dayMs)))
  assert.equal(queryHistory(store,{now}).range,'day')
  for (const [range,n] of Object.entries({day:1,week:3,month:7,'24h':2,'7d':5,'30d':9,'90d':11})) {
    const report = queryHistory(store,{now,range})
    assert.equal(report.totals.tokens,n*10,range)
    assert.equal(report.groups[0].tokens,n*10)
    const keys = report.series.map(row=>row.key)
    assert.equal(keys.length,n)
    assert.deepEqual(keys,[...keys].sort())
  }
})

test('local days handle DST, preserve date-only buckets and avoid double counting hourly detail',()=>{
  const at = Date.parse('2026-11-01T11:00:00Z')
  const hours = ['03','04','05','06'].map(h=>hour(Date.parse('2026-11-01T'+h+':00:00Z')))
  const options = {now:at,timeZone:'America/New_York'}
  const store = mergeHistoryBuckets(createHistoryStore(),hours,{observedAt:at})
  assert.equal(queryHistory(store,options).totals.tokens,30)
  assert.equal(queryHistory(store,{now:at}).totals.tokens,40)
  const mixed = mergeHistoryBuckets(store,[bucket({day:'2026-11-01',uncachedInput:45})],{observedAt:at})
  assert.equal(queryHistory(mixed,options).totals.tokens,45)
  const rolling = queryHistory(mixed,{...options,range:'24h'})
  assert.equal(rolling.series.length,4)
  assert.equal(rolling.totals.tokens,40)
})

test('native totals, reported and estimated prices, unknown costs and partial coverage stay distinct',()=>{
  const store = journal(
    {provider:'codex',day:'2026-12-16',model:'native',costSource:'reported',costUsd:3,costRate:99,
      totals:{uncachedInputTokens:9,cachedInputTokens:4,cacheCreationTokens:1,outputTokens:6,reasoningTokens:3}},
    bucket({model:'estimated',costSource:'estimated',costUsd:2}),
    bucket({model:'rate',uncachedInput:500000,output:100000,cacheRead:100000,cacheWrite:100000,
      costRate:{input:2,output:5,cacheRead:1,cacheWrite:4}}),
    bucket({model:'missing',costUsd:0,unpricedRecords:1})
  )
  const {totals,groups} = queryHistory(store,{now})
  assert.deepEqual(totals,{tokens:800040,input:500029,output:100006,cache:200005,reasoningInOutput:3,
    reportedCostUsd:3,estimatedCostUsd:4,totalCostUsd:7,priced:true,unpriced:true,partialPrice:true})
  assert.equal(groups.find(g=>g.key==='native').tokens,20)
  assert.equal(groups.find(g=>g.key==='missing').priced,false)
  assert.equal(groups.find(g=>g.key==='rate').estimatedCostUsd,2)
  const free = queryHistory(journal(bucket({costUsd:0,costSource:'reported'})),{now}).totals
  assert.ok(free.priced && !free.unpriced && !free.partialPrice)
  const partial = queryHistory(journal(bucket({costUsd:2,unpricedRecords:1})),{now}).totals
  assert.ok(partial.partialPrice)
  assert.equal(partial.totalCostUsd,2)
})

test('grouping tracks unattributed token share and filters driver aliases without guessing accounts',()=>{
  const store = journal(
    bucket({accountId:'a',projectId:'p',threadId:'t',proven:true}),
    bucket({provider:'claude',model:'b',uncachedInput:30,instanceId:'a',accountId:'a',inferred:true}),
    bucket({provider:'other',model:'c',uncachedInput:50})
  )
  for (const [groupBy,key] of [['project','p'],['account','a'],['thread','t']]) {
    const report = queryHistory(store,{now,groupBy,hiddenDrivers:['other']})
    assert.deepEqual(report.coverage,{unattributedTokens:30,attributedTokens:10,attributedCoverage:0.25})
    assert.deepEqual(report.groups.map(g=>g.key),['unattributed',key])
  }
  assert.deepEqual(queryHistory(store,{now,groupBy:'provider',driver:'claudeAgent'}).groups.map(g=>g.key),['claude'])
  assert.equal(queryHistory(store,{now,hiddenDrivers:['claudeAgent']}).totals.tokens,60)
  assert.equal(queryHistory(store,{now,driver:'absent'}).coverage.attributedCoverage,null)
})

// Regression: v0.9.0/v0.9.1 added up sliding sub-hour buckets every time the range changed.
test('shifting sub-hour readings of one hour collapse into a single bucket instead of multiplying',()=>{
  const at = Date.parse('2026-12-16T21:42:13Z')
  let store = createHistoryStore()
  for (const [i,stamp] of ['21:42:03','21:42:08','21:42:13','21:00:00','21:59:59.999'].entries()) {
    store = mergeHistoryBuckets(store,[hour(Date.parse('2026-12-16T'+stamp+'Z'),{output:275,costUsd:275.46,costSource:'reported'})],{observedAt:at+i})
    assert.equal(store.entries.length,1)
    assert.equal(store.entries[0].hourStart,'2026-12-16T21:00:00.000Z')
  }
  const report = queryHistory(store,{now:at+3600000,range:'24h'})
  assert.equal(report.totals.tokens,285)
  assert.equal(report.totals.reportedCostUsd,275.46)
  assert.deepEqual(report.series.map(row=>row.key),['2026-12-16T21:00:00.000Z'])
  // Offsets and epoch milliseconds land in the same hour. Different hours stay separate.
  const other = mergeHistoryBuckets(store,[bucket({hourStart:'2026-12-16T23:30:00+02:00'}),bucket({hourStart:Date.parse('2026-12-16T21:20:00Z')}),
    hour(Date.parse('2026-12-16T22:05:00Z'))],{observedAt:at+9})
  assert.deepEqual(other.entries.map(e=>e.hourStart),['2026-12-16T21:00:00.000Z','2026-12-16T22:00:00.000Z'])
})

test('a store corrupted by sub-hour duplicates heals on prune, merge, query and restore',()=>{
  const entry = (hourStart,observedAt,patch) => ({...journal(bucket({hourStart,day:hourStart.slice(0,10)})).entries[0],hourStart,observedAt,...patch})
  const stale = entry('2026-12-16T21:42:03.000Z',now-3000,{uncachedInput:7})
  const corrupted = {...createHistoryStore(),entries:[
    entry('2026-12-16T21:42:13.000Z',now-1000,{uncachedInput:30}),stale,entry('2026-12-16T21:42:08.000Z',now-2000,{uncachedInput:20}),
    entry('2026-12-16T09:15:00.000Z',now-1000),entry('2026-12-16T09:45:00.000Z',now-500,{model:'other'})]}
  const copy = structuredClone(corrupted)
  assert.equal(queryHistory(corrupted,{now:now+10*3600000,range:'24h'}).totals.tokens,30+10+10)
  const pruned = pruneHistory(corrupted,now)
  assert.deepEqual(pruned.entries.map(e=>[e.hourStart,e.model,e.uncachedInput]),
    [['2026-12-16T21:00:00.000Z','m',30],['2026-12-16T09:00:00.000Z','m',10],['2026-12-16T09:00:00.000Z','other',10]])
  assert.deepEqual(corrupted,copy)
  assert.deepEqual(pruneHistory(pruned,now),pruned)
  const merged = mergeHistoryBuckets(corrupted,[hour(Date.parse('2026-12-16T21:42:20Z'),{uncachedInput:31})],{observedAt:now})
  assert.equal(merged.entries.length,3)
  assert.equal(merged.entries.find(e=>e.hourStart.startsWith('2026-12-16T21')).uncachedInput,31)
  // An old backup restores into normalized hours as well.
  const backup = JSON.parse(exportHistoryJson(corrupted,{now}))
  assert.equal(backup.entries.length,3)
  const rawBackup = {...backup,entries:[{...backup.entries[0],hourStart:'2026-12-16T21:42:03.000Z',uncachedInput:5},{...backup.entries[0],hourStart:'2026-12-16T21:42:08.000Z',uncachedInput:6,observedAt:now}]}
  const restored = restoreHistoryJson(createHistoryStore(),JSON.stringify(rawBackup),{now})
  assert.equal(restored.ok,true)
  assert.deepEqual(restored.store.entries.map(e=>[e.hourStart,e.uncachedInput]),[['2026-12-16T21:00:00.000Z',6]])
  assert.equal(normalizeHistoryStore(restored.store),restored.store)
  assert.deepEqual(normalizeHistoryStore({...corrupted,entries:null}).entries,[])
})

test('daily and hourly readings of a provider day never double count in any calendar range',()=>{
  const dailyDay = bucket({model:'daily-model',uncachedInput:1000})
  const hourlyA = hour(Date.parse('2026-12-16T09:00:00Z'),{model:'hourly-model',uncachedInput:40,projectId:'p'})
  const hourlyB = hour(Date.parse('2026-12-16T10:00:00Z'),{model:'other',uncachedInput:60})
  const yesterday = hour(Date.parse('2026-12-15T10:00:00Z'),{uncachedInput:7})
  const store = journal(hourlyA,dailyDay,hourlyB,yesterday,{...hourlyA,provider:'claude',uncachedInput:3})
  for (const range of ['day','week','month','7d','30d','90d']) {
    const report = queryHistory(store,{now,range})
    // Today: the daily total wins for codex; claude has hours only. Yesterday is hours only.
    assert.equal(report.totals.tokens,1000+3+(range==='day'?0:7),range)
    assert.equal(queryHistory(store,{now,range,driver:'codex'}).totals.tokens,1000+(range==='day'?0:7),range)
    assert.equal(queryHistory(store,{now,range,driver:'claude'}).totals.tokens,3,range)
  }
  // Switching ranges back and forth is invariant, including the rolling hourly view.
  const sequence = ['day','7d','30d','24h','day','month','day','90d','week','day']
  const totals = sequence.map(range=>queryHistory(store,{now,range}).totals.tokens)
  assert.deepEqual(totals.filter((_,i)=>sequence[i]==='day'),[1003,1003,1003,1003])
  assert.equal(queryHistory(store,{now,range:'24h'}).totals.tokens,40+60+3)
  // A daily reading of another day does not hide today's hours, and a hidden or filtered provider does not leak.
  const noToday = journal(hourlyA,bucket({day:'2026-12-14',uncachedInput:500}))
  assert.equal(queryHistory(noToday,{now,range:'7d'}).totals.tokens,40+500)
  assert.equal(queryHistory(store,{now,range:'day',hiddenDrivers:['codex']}).totals.tokens,3)
  // Timezones: the hourly instant's local day decides which daily reading replaces it.
  const tz = {now:Date.parse('2026-12-16T20:00:00Z'),timeZone:'Asia/Tokyo',range:'day'}
  const tokyo = journal(hour(Date.parse('2026-12-16T05:00:00Z'),{uncachedInput:5}),hour(Date.parse('2026-12-16T16:00:00Z'),{uncachedInput:6}),
    bucket({day:'2026-12-16',uncachedInput:99}))
  assert.equal(queryHistory(tokyo,tz).totals.tokens,6)
  assert.equal(queryHistory(tokyo,{...tz,timeZone:'UTC'}).totals.tokens,99)
})

test('provider, model and environment labels with emails or paths never enter or leave the journal',()=>{
  const leaks = /private-user|example\.invalid|[A-Za-z]:[\\/]|\/Users\/|\/home\/|file:|~\//
  const exported = store => [exportHistoryJson(store,{now}),exportHistoryCsv(store)]
  const dirty = ['D:\\private-user\\model','C:/Users/private-user/m','\\\\server\\private-user','/home/private-user/model','/Users/private-user/m',
    '~/private-user/m','file:///private-user/m','private-user@example.invalid','run /Users/private-user/x',
    'prefix/home/alice/x','~alice/foo']
  for (const value of dirty) {
    assert.equal(containsPiiOrPath(value),true,value)
    // A private model is dropped from the row but the usage still counts. A private provider drops the row.
    const store = journal(bucket({model:value}),bucket({provider:value,model:'clean'}),bucket({environmentId:value}),
      bucket({projectId:value,threadId:value,accountId:value,model:'attributed'}))
    assert.deepEqual(store.entries.map(e=>[e.provider,e.model]),[['codex',null],['codex','attributed']])
    for (const text of exported(store)) assert.doesNotMatch(text,leaks)
    assert.equal(queryHistory(store,{now}).totals.tokens,20)
    const scrubbed = createHistoryStore({environmentId:value})
    assert.equal(scrubbed.environmentId,'default')
    assert.equal(mergeHistoryBuckets(createHistoryStore(),[bucket()],{environmentId:value,observedAt:now}).entries.length,0)
    // Legacy rows already in storage are scrubbed again on export, prune and restore.
    const legacy = {...createHistoryStore(),entries:[
      {...store.entries[0],model:value},{...store.entries[0],provider:value,model:'x'},{...store.entries[0],environmentId:value,model:'y'},
      {...store.entries[0],model:'z',projectId:value,threadId:value,accountId:value}]}
    for (const text of exported(legacy)) assert.doesNotMatch(text,leaks)
    assert.deepEqual(pruneHistory(legacy,now).entries.map(e=>[e.provider,e.model,e.projectId]),[['codex',null,undefined],['codex','z',undefined]])
    assert.doesNotMatch(exportHistoryJson({...legacy,environmentId:value},{now}),leaks)
    assert.equal(JSON.parse(exportHistoryJson({...legacy,environmentId:value},{now})).environmentId,'default')
    const backup = JSON.parse(exportHistoryJson(journal(bucket()),{now}))
    for (const patch of [{model:value},{provider:value},{environmentId:value}])
      assert.equal(restoreHistoryJson(journal(),JSON.stringify({...backup,entries:[{...backup.entries[0],...patch}]}),{now}).ok,false)
    assert.equal(restoreHistoryJson(journal(),JSON.stringify({...backup,environmentId:value}),{now}).ok,false)
  }
})

test('legitimate provider, model and identifier labels pass the privacy check',()=>{
  const clean = ['openai/gpt-5','opencode/deepseek-v4.1-flash-free','claude-sonnet-4-5','claude-opus-4.5-20251101','gpt-5.1-codex:high','anthropic/claude-3.7-sonnet',
    'env-1','local','default','123e4567-e89b-12d3-a456-426614174000','acct_9fA2','thread-0001','my project','x/y/z']
  for (const value of clean) assert.equal(containsPiiOrPath(value),false,value)
  const store = journal(...clean.map(model=>bucket({model,projectId:model,threadId:model,accountId:model,provider:model})))
  assert.equal(store.entries.length,clean.length)
  for (const e of store.entries) assert.deepEqual([e.provider,e.model,e.projectId,e.threadId,e.accountId],Array(5).fill(e.provider))
  const json = exportHistoryJson(store,{now})
  for (const value of clean) assert.ok(json.includes(JSON.stringify(value)),value)
  const csv = exportHistoryCsv(store)
  assert.equal(csv.trim().split('\r\n').length,clean.length+1)
  const restored = restoreHistoryJson(createHistoryStore(),json,{now})
  assert.equal(restored.ok,true)
  assert.equal(restored.store.entries.length,clean.length)
  for (const id of ['env-1','123e4567-e89b-12d3-a456-426614174000']) {
    const named = mergeHistoryBuckets(createHistoryStore({environmentId:id}),[bucket({environmentId:id})],{environmentId:id,observedAt:now})
    assert.equal(named.environmentId,id)
    assert.equal(named.entries.length,1)
  }
})