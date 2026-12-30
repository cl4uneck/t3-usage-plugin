import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {
  HISTORY_SCHEMA, DEFAULT_RETENTION_DAYS, historyStorageKey, createHistoryStore, pruneHistory,
  mergeHistoryBuckets, exportHistoryJson, restoreHistoryJson, exportHistoryCsv, queryHistory,
  containsPiiOrPath, normalizeHistoryStore, RETENTION_FOREVER, isForeverRetention, HISTORY_COMPACT_SCHEMA,
  compactHistoryEntries, compactHistoryStore, encodeHistoryStore, decodeHistoryStore, estimateHistoryBytes, historyRangeStart
} from '../src/historyStore.js'

const now = Date.parse('2026-12-16T12:00:00Z') // Wednesday
const dayMs = 86400000
const iso = time => new Date(time).toISOString()
const bucket = (patch = {}) => ({provider:'codex',model:'m',day:'2026-12-16',uncachedInput:10,...patch})
const hour = (time,patch) => bucket({day:iso(time).slice(0,10),hourStart:iso(time),...patch})
const journal = (...buckets) => mergeHistoryBuckets(createHistoryStore(),buckets,{observedAt:now})

const forever = () => createHistoryStore({retentionDays:null})
const dateAgo = days => iso(now-days*dayMs).slice(0,10)
const roundtrip = store => decodeHistoryStore(JSON.parse(JSON.stringify(encodeHistoryStore(store))))

test('Forever keeps all years, rolls only expired days into the archive and honors finite retention again',()=>{
  assert.equal(RETENTION_FOREVER,null)
  assert.equal(createHistoryStore({retentionDays:'forever'}).retentionDays,null)
  for (const v of [null,'forever']) assert.ok(isForeverRetention(v))
  for (const v of [undefined,0,365,Infinity,'null']) assert.ok(!isForeverRetention(v))
  const entries = [0,119,364,366,367,1800,3652].map(days => bucket({day:dateAgo(days),threadId:'t'+days}))
  const store = mergeHistoryBuckets(forever(),entries,{observedAt:now})
  assert.equal(store.retentionDays,null)
  assert.equal(store.entries.filter(e=>e.granularity==='month').length,3)
  assert.equal(historyRangeStart('all',dateAgo(0),store.entries),dateAgo(3652).slice(0,7)+'-01')
  assert.equal(historyRangeStart('365d',dateAgo(0)),dateAgo(364))
  assert.equal(queryHistory(store,{now,range:'all'}).totals.tokens,70)
  // Calendar queries include the whole archive month intersecting the start.
  assert.equal(queryHistory(store,{now,range:'365d'}).totals.tokens,50)
  assert.equal(queryHistory(store,{now,range:'month'}).totals.tokens,10)
  for (const range of ['all','365d']) assert.ok(queryHistory(store,{range,now}).series.every(v=>v.key.length===7))
  assert.equal(queryHistory(pruneHistory(store,now,90),{range:'all',now}).totals.tokens,10)
  assert.deepEqual(compactHistoryStore(store,now),store)
  assert.deepEqual(roundtrip(store),store)
  assert.deepEqual(mergeHistoryBuckets(store,entries,{observedAt:now}),store)
  const later = compactHistoryStore(store,now+5*dayMs)
  assert.equal(queryHistory(later,{now:now+5*dayMs,range:'all'}).totals.tokens,70)
  assert.equal(queryHistory(later,{now:now+5*dayMs,range:'365d'}).totals.tokens,50)
  assert.equal(queryHistory(compactHistoryStore(later,now+4000*dayMs),{now:now+4000*dayMs,range:'all'}).totals.tokens,70)
})

test('mid-month ranges deduplicate source UTC days even when local hours cross the month boundary',()=>{
  const at = Date.parse('2025-12-31T23:00:00Z')
  const reading = mergeHistoryBuckets(forever(),[hour(at)],{observedAt:at}).entries[0]
  const archive = {...reading,day:'2025-12-01',hourStart:null,granularity:'month',archiveDays:2**30,uncachedInput:42}
  const store = {...forever(),entries:[archive,reading]}
  const options = {now,range:'365d',timeZone:'Asia/Tokyo'}
  const result = queryHistory(store,options)
  assert.equal(result.totals.tokens,42)
  assert.deepEqual(result.series.map(row=>[row.key,row.tokens]),[['2025-12',42]])
  archive.archiveDays = 1
  assert.equal(queryHistory(store,options).totals.tokens,52)
  assert.equal(queryHistory(store,{...options,now:at,range:'24h'}).totals.tokens,10)
})

test('archive restore sums disjoint days but keeps wider overlapping coverage, then newer observations',()=>{
  const base = {...journal(bucket()).entries[0],day:'2024-01-01',granularity:'month',unpriced:false}
  const archive = (archiveDays,observedAt,uncachedInput) => ({...forever(),entries:[
    {...base,archiveDays,observedAt,uncachedInput,reportedCostUsd:uncachedInput/100}]})
  function check(left,right,expected) {
    for (const [current,incoming] of [[left,right],[right,left]]) {
      const result = restoreHistoryJson(current,exportHistoryJson(incoming),{now})
      assert.equal(result.ok,true)
      assert.deepEqual(result.store.entries.map(e=>[e.archiveDays,e.uncachedInput,e.reportedCostUsd]),[expected])
    }
  }
  const first = archive(0b0011,now-1,20)
  check(first,archive(0b1100,now,30),[0b1111,50,0.5])
  check(first,archive(0b0111,now-2,35),[0b0111,35,0.35])
  check(first,archive(0b0011,now,25),[0b0011,25,0.25])
  check(first,archive(0b1110,now-2,40),[0b1110,40,0.4])
  check(first,archive(0b0110,now,22),[0b0110,22,0.22])
})

test('tier boundaries keep hot hours, authoritative days and partial daily subtotals distinct',()=>{
  const h = 3600000
  const readings = [0,24,47,48,49,50].map(n=>hour(now-n*h,{output:5,reasoningTokens:2,cacheRead:3,cacheWrite:1,
    threadId:'t',costUsd:n===50?undefined:0.1,costSource:n===49?'reported':'estimated'}))
  const store = mergeHistoryBuckets(forever(),readings,{observedAt:now})
  assert.equal(store.entries.filter(e=>e.hourStart).length,4)
  assert.equal(queryHistory(store,{now,range:'24h'}).totals.tokens,38)
  const subtotal = store.entries.find(e=>!e.hourStart)
  assert.equal(subtotal.threadId,'t')
  assert.equal(subtotal.reportedCostUsd,0.1)
  assert.equal(subtotal.estimatedCostUsd,null)
  assert.equal(subtotal.unpriced,true)
  assert.deepEqual(queryHistory(store,{now,range:'7d'}).totals,{
    tokens:114,input:60,output:30,cache:24,reasoningInOutput:12,reportedCostUsd:0.1,estimatedCostUsd:0.4,
    totalCostUsd:0.5,priced:true,unpriced:true,partialPrice:true})
  assert.deepEqual(mergeHistoryBuckets(roundtrip(store),readings,{observedAt:now}),store)
  const next = pruneHistory(roundtrip(store),now+3*h)
  assert.equal(queryHistory(next,{now:now+3*h,range:'7d'}).totals.tokens,114)
  const daily = bucket({day:dateAgo(2),model:'native',uncachedInput:999})
  const replaced = mergeHistoryBuckets(next,[daily],{observedAt:now+3*h})
  assert.equal(queryHistory(replaced,{now:now+3*h,range:'7d'}).totals.tokens,999+38)
  const canonical = mergeHistoryBuckets(forever(),[{...daily,provider:'claude'},
    hour(now-50*h,{provider:'claudeAgent'})],{observedAt:now})
  assert.equal(canonical.entries.length,1)
  assert.equal(canonical.entries[0].uncachedInput,999)
})

test('day and month rollups preserve dimensions, costs, unpriced coverage and historical provenance',()=>{
  const base = journal(bucket({projectId:'p',accountId:'a',threadId:'today'})).entries[0]
  const entries = [30,91,400,401].flatMap(n=>[
    {...base,day:dateAgo(n),threadId:'a',reportedCostUsd:0.11,unpriced:false,observedAt:now-1},
    {...base,day:dateAgo(n),threadId:'b',estimatedCostUsd:0.22,restored:true,freshness:'historical'},
    {...base,day:dateAgo(n),threadId:'c',accountId:'other',projectId:'q'}])
  const compact = compactHistoryEntries(entries,now)
  assert.equal(compact.length,7)
  assert.equal(compact.filter(e=>e.threadId).length,3)
  const archived = compact.find(e=>e.granularity==='month'&&e.accountId==='a')
  assert.deepEqual([archived.projectId,archived.threadId,archived.day,archived.observedAt,archived.restored,archived.freshness],
    ['p',undefined,dateAgo(400).slice(0,7)+'-01',now,true,'historical'])
  assert.deepEqual([archived.reportedCostUsd,archived.estimatedCostUsd,archived.unpriced],[0.22,0.44,true])
  const other = compact.find(e=>e.granularity==='month'&&e.accountId==='other')
  assert.deepEqual([other.reportedCostUsd,other.estimatedCostUsd],[null,null])
  const store = {...forever(),entries:compact}
  assert.deepEqual(roundtrip(store),store)
  for (const groupBy of ['account','project','provider','model']) {
    const options = {range:'all',now,groupBy}
    assert.deepEqual(queryHistory(store,options),queryHistory({...store,entries},options))
  }
})

test('replaying old thread snapshots and combining disjoint archive backups do not duplicate usage',()=>{
  const readings = [91,400].flatMap(days=>['a','b'].map(threadId=>bucket({day:dateAgo(days),threadId})))
  readings.push(hour(now-110*dayMs,{threadId:'x'}))
  const store = mergeHistoryBuckets(forever(),readings,{observedAt:now})
  const replay = mergeHistoryBuckets(roundtrip(store),readings,{observedAt:now+1})
  const total = s => queryHistory(s,{range:'all',now}).totals.tokens
  assert.equal(total(replay),50)
  const older = mergeHistoryBuckets(forever(),[bucket({day:dateAgo(401)})],{observedAt:now})
  const backup = exportHistoryJson(older)
  const restored = restoreHistoryJson(replay,backup,{now}).store
  assert.equal(total(restored),60)
  assert.equal(total(restoreHistoryJson(restored,backup,{now}).store),60)
  const duplicate = {...journal(bucket()).entries[0],day:dateAgo(401)}
  assert.equal(total({...restored,entries:[...restored.entries,duplicate]}),60)
})

test('compact and portable backups retain exact costs, offsets, rates and reject unsafe or cross-environment data',()=>{
  const at = now+321
  const rate = {input:0.001,output:20}
  const raw = journal(bucket({costRate:rate,costSource:'reported',costUsd:0.12345678912345678}),
    bucket({model:'two',costRate:rate,costUsd:0}),hour(now-15*3600000,{day:dateAgo(0),costRate:0}))
  raw.entries[0].observedAt = at
  assert.deepEqual(decodeHistoryStore(JSON.parse(JSON.stringify(raw))),raw)
  assert.deepEqual(roundtrip(raw),raw)
  assert.equal(encodeHistoryStore(raw).c.length,2)
  assert.equal(HISTORY_COMPACT_SCHEMA,2)
  const store = mergeHistoryBuckets({...raw,retentionDays:null},[bucket({day:dateAgo(900)})],{observedAt:at})
  const compact = encodeHistoryStore(store)
  assert.equal(compact.v,2)
  assert.equal(compact.r,null)
  assert.equal(new Set(compact.d).size,compact.d.length)
  assert.equal(JSON.parse(exportHistoryJson(raw)).schema,1)
  assert.equal(JSON.parse(exportHistoryJson(store)).schema,2)
  for (const [backup,source] of [[exportHistoryJson(raw),raw],[exportHistoryJson(store),store],[JSON.stringify(compact),store]]) {
    const restored = restoreHistoryJson(forever(),backup,{now:at})
    assert.ok(restored.ok)
    assert.deepEqual(queryHistory(restored.store,{now:at,range:'all'}),queryHistory(source,{now:at,range:'all'}))
    assert.ok(restored.store.entries.every(e=>e.restored&&e.freshness==='historical'))
    assert.deepEqual(restoreHistoryJson(restored.store,backup,{now:at}),restored)
    assert.equal(restoreHistoryJson(createHistoryStore({environmentId:'other'}),backup,{now:at}).error,'ENVIRONMENT_MISMATCH')
  }
  for (const invalid of [{d:['/home/private',...compact.d.slice(1)]},{c:[{input:1,email:'bad'}]},
    {rows:[compact.rows[0],[]]},{rows:[[1,-3,...compact.rows[0].slice(2)]]}]) {
    const result = restoreHistoryJson(store,JSON.stringify({...compact,...invalid}),{now:at})
    assert.equal(result.ok,false)
    assert.equal(result.store,store)
  }
})

test('five years of multi-provider history fit in 100 KB and retain exact query totals',t=>{
  const entries = []
  let tokenCount = 0, reportedMicros = 0, estimatedMicros = 0
  const start = Date.parse('2021-12-16T00:00:00Z')
  for (let time=start;time<=now;time+=dayMs) {
    const day = iso(time).slice(0,10)
    const n = (time-start)/dayMs
    // Eight hourly readings across two chats plus two per-chat daily snapshots from a second provider.
    for (let i=0;i<10;i++) {
      const hourly = i<8
      const chat = i%2
      const input = 500+(n*53+i*101)%5000, output = 150+(n*7+i*3)%800
      const micros = input*3+output*12
      const missing = (n+i)%61===0
      const entry = {environmentId:'default',provider:hourly?'codex':'claude',model:(hourly?'gpt-':'sonnet-')+(n%2+1),
        projectId:'project-'+(n%2),threadId:'thread-'+n+'-'+chat,accountId:hourly?'work':'personal',
        day,hourStart:hourly?iso(time+(5+i)*3600000):null,uncachedInput:input,cacheRead:900,cacheWrite:50,
        output,reasoningTokens:100,reasoningIncludedInOutput:true,observedAt:time+12*3600000,freshness:'observed',
        reportedCostUsd:!missing&&hourly?micros/1e6:null,estimatedCostUsd:!missing&&!hourly?micros/1e6:null,unpriced:missing}
      tokenCount += input+output+950
      if (!missing && hourly) reportedMicros += micros
      if (!missing && !hourly) estimatedMicros += micros
      entries.push(entry)
    }
  }
  const raw = {...forever(),entries,updatedAt:now}
  const rawBytes = Buffer.byteLength(JSON.stringify(raw))
  const store = compactHistoryStore(raw,now)
  const stats = estimateHistoryBytes(store)
  const encoded = JSON.stringify(encodeHistoryStore(store))
  const saved = 100*(1-stats.bytes/rawBytes)
  t.diagnostic(JSON.stringify({rawBytes,rawRows:entries.length,...stats,savedPercent:saved.toFixed(3)}))
  assert.equal(stats.bytes,Buffer.byteLength(encoded))
  assert.equal(stats.rawJsonBytes,Buffer.byteLength(JSON.stringify(store)))
  assert.equal(stats.entries,stats.monthlyEntries+stats.dailyEntries+stats.hourlyEntries)
  assert.ok(stats.bytes<100000 && saved>=85)
  const totals = queryHistory(store,{range:'all',now}).totals
  assert.deepEqual([totals.tokens,totals.reportedCostUsd,totals.estimatedCostUsd,totals.unpriced],
    [tokenCount,reportedMicros/1e6,estimatedMicros/1e6,true])
  const decoded = decodeHistoryStore(JSON.parse(encoded))
  assert.deepEqual(decoded,store)
  for (const range of ['24h','day','week','month','7d','30d','90d','365d','all']) {
    const options = {range,now}
    const report = queryHistory(store,options)
    assert.deepEqual(queryHistory(decoded,options),report)
    if (range === '365d') {
      // The first month contributes archived subtotals plus in-range days. The
      // unarchived part of the cutoff day still falls outside the 365-day range.
      const days = compactHistoryEntries(entries,now,false).filter(e=>e.day >= '2025-12-17' ||
        (e.day >= '2025-12-01' && (e.throughHour ?? Date.parse(e.day)) < now-365*dayMs))
      assert.deepEqual(queryHistory({...raw,entries:days},{range:'all',now}).totals,report.totals,range)
    } else assert.deepEqual(queryHistory(raw,options).totals,report.totals,range)
  }
})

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
