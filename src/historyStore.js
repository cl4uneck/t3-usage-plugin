import {canonicalDriver,tokens} from './model.js'

export const HISTORY_SCHEMA = 1
export const HISTORY_COMPACT_SCHEMA = 2
export const DEFAULT_RETENTION_DAYS = 90
export const RETENTION_FOREVER = null
export const isForeverRetention = value => value === RETENTION_FOREVER || value === 'forever'
export const historyStorageKey = environmentId => 'history-v1-' + (environmentId || 'default')

const DAY = 86400000
const HOUR = 3600000
const counts = ['uncachedInput','cacheRead','cacheWrite','output','reasoningTokens']
const dimensions = ['projectId','threadId','accountId']
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isLabel = value => typeof value === 'string' && !!value.trim()
// Some integrations expose a home directory or login in place of an opaque ID.
// Provider/model IDs such as openai/gpt-5 or claude-sonnet-4-5 stay valid. Emails, drive or UNC paths,
// POSIX home/file paths and any value starting with a slash never enter or leave the journal.
const piiPattern = /[^\s@]+@[^\s@]+\.[^\s@]+|[a-z]:[\\/]|\\\\|\/(?:Users|home)\/|~[A-Za-z0-9_.-]*[\\/]|\bfile:|^[\\/]/i
export const containsPiiOrPath = value => typeof value === 'string' && piiPattern.test(value.trim())
const isIdentifier = value => isLabel(value) && !containsPiiOrPath(value)
const isCount = value => Number.isSafeInteger(value) && value >= 0
const isPrice = value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
const isTime = value => isCount(value) && value <= 8640000000000000
export const normalizeRetentionDays = days => isForeverRetention(days) ? RETENTION_FOREVER :
  Number.isFinite(days) ? Math.max(7,Math.min(365,Math.trunc(days))) : DEFAULT_RETENTION_DAYS
const isoDay = time => new Date(time).toISOString().slice(0,10)
const validDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  isTime(Date.parse(day)) && isoDay(day) === day

// Every hourly reading is keyed by its exact UTC hour. Sliding windows with shifting minutes or
// seconds must never create a new bucket for the same hour.
function hourIso(value) {
  let time
  if (isTime(value)) time = value
  else if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
      !validDay(value.slice(0,10)) || !isTime(time = Date.parse(value))) return null
  return new Date(Math.floor(time / HOUR) * HOUR).toISOString()
}

export function createHistoryStore({retentionDays = DEFAULT_RETENTION_DAYS, environmentId = 'default'} = {}) {
  return {schema:HISTORY_SCHEMA, environmentId:isIdentifier(environmentId) ? environmentId : 'default',
    retentionDays:normalizeRetentionDays(retentionDays), entries:[], updatedAt:null}
}

// Repair entries from earlier versions: normalize hours, drop private labels and collapse duplicate
// keys, keeping the latest observation. Unchanged data keeps its identity.
function healEntry(e) {
  if (!isRecord(e) || !isIdentifier(e.provider) || (e.environmentId != null && !isIdentifier(e.environmentId))) return null
  let hourStart = null
  if (e.hourStart != null) {
    hourStart = hourIso(e.hourStart)
    if (!hourStart) return null
  }
  const model = e.model == null || (isLabel(e.model) && !containsPiiOrPath(e.model)) ? e.model : null
  const unsafe = dimensions.filter(k => Object.hasOwn(e,k) && !isIdentifier(e[k]))
  if (hourStart === (e.hourStart ?? null) && model === e.model && !unsafe.length) return e
  const next = {...e, hourStart, model}
  for (const k of unsafe) delete next[k]
  return next
}

function healEntries(entries) {
  const byKey = new Map()
  let changed = false
  for (const e of Array.isArray(entries) ? entries : []) {
    const next = healEntry(e)
    if (next !== e) changed = true
    if (!next) continue
    const key = entryKey(next)
    const previous = byKey.get(key)
    if (previous) changed = true
    byKey.set(key,mergeSnapshot(previous,next))
  }
  return changed || !Array.isArray(entries) ? [...byKey.values()] : entries
}

// Idempotent. Returns the same store when it needs no repair.
export function normalizeHistoryStore(store) {
  const entries = healEntries(store?.entries)
  const retentionDays = normalizeRetentionDays(store?.retentionDays)
  return entries === store?.entries && retentionDays === store.retentionDays ? store : {...store, entries, retentionDays}
}

const monthly = e => e.granularity === 'month'
const authoritative = e => !e.hourStart && !monthly(e) && e.throughHour == null
const dailyKey = (e,day = e.day) => JSON.stringify([e.environmentId,canonicalDriver(e.provider),day])
const monthStart = day => day.slice(0,8) + '01'
const dayBit = day => 2 ** (Number(day.slice(8)) - 1)
const entryTime = e => e.throughHour ?? Date.parse(e.hourStart ?? e.day)
const archiveKey = e => entryKey({...e,day:monthStart(e.day),granularity:'month',threadId:undefined})
const coversDay = (archive,day) => archive && (archive.archiveDays == null || (archive.archiveDays & dayBit(day)))

// Add decimal prices in their common unit when possible. Keep the original precision of
// fractional rates and distinguish free usage from a missing price.
function sumPrice(a,b) {
  if (a == null || b == null) return a ?? b ?? null
  const x = Math.round(a * 1e9), y = Math.round(b * 1e9)
  return Number.isSafeInteger(x+y) && x/1e9 === a && y/1e9 === b ? (x+y)/1e9 : a+b
}

function combine(a,b) {
  const result = {...a,observedAt:Math.max(a.observedAt,b.observedAt),unpriced:a.unpriced || b.unpriced}
  for (const k of counts) result[k] += b[k]
  for (const k of ['reportedCostUsd','estimatedCostUsd']) result[k] = sumPrice(a[k],b[k])
  if (b.restored) result.restored = true
  if (b.freshness === 'historical') result.freshness = 'historical'
  if (JSON.stringify(a.costRate) !== JSON.stringify(b.costRate)) delete result.costRate
  if (b.throughHour != null) result.throughHour = Math.max(a.throughHour ?? 0,b.throughHour)
  if (b.archiveDays) result.archiveDays = (a.archiveDays ?? 0) | b.archiveDays
  return result
}

function aggregate(map,e) {
  const key = entryKey(e)
  const previous = map.get(key)
  map.set(key,previous ? combine(previous,e) : e)
}

// A derived daily subtotal may still share a day with hot hours. Its last covered hour
// distinguishes it from an authoritative snapshot and makes a replay safe.
export function compactHistoryEntries(entries, now = Date.now(), archive = true) {
  return compact(healEntries(entries),now,archive)
}

function compact(entries,now,archive) {
  const daily = new Set(), covered = new Map(), archives = new Map()
  for (const e of entries) {
    if (monthly(e)) archives.set(entryKey(e),e)
    else if (authoritative(e)) daily.add(dailyKey(e))
    else if (e.throughHour != null) covered.set(entryKey(e),e.throughHour)
  }
  const days = new Map()
  for (let e of entries) {
    if (monthly(e)) continue
    if (e.hourStart) {
      const time = Date.parse(e.hourStart)
      if (time >= now - 48*HOUR) {
        days.set(entryKey(e),e)
        continue
      }
      if (daily.has(dailyKey(e))) continue
      e = {...e,hourStart:null,throughHour:time}
      if (covered.get(entryKey(e)) >= time ||
          (time < now - 90*DAY && e.threadId && covered.get(entryKey({...e,threadId:undefined})) >= time)) continue
    } else if (e.throughHour != null && daily.has(dailyKey(e))) continue
    if (e.threadId && entryTime(e) < now - 90*DAY) {
      e = {...e}
      delete e.threadId
    }
    aggregate(days,e)
  }
  const result = []
  for (const e of days.values()) {
    if (!archive || entryTime(e) >= now - 365*DAY) {
      result.push(e)
      continue
    }
    // One bit per day keeps partial months idempotent as the archive advances day by day.
    const row = {...e,day:monthStart(e.day),granularity:'month',archiveDays:dayBit(e.day)}
    delete row.throughHour
    const prior = archives.get(entryKey(row))
    if (!coversDay(prior,e.day)) aggregate(archives,row)
  }
  return result.concat([...archives.values()])
}

export function pruneHistory(store, now = Date.now(), retentionDays = store.retentionDays) {
  const days = normalizeRetentionDays(retentionDays)
  const entries = healEntries(store.entries)
  const retained = days === null ? entries : entries.filter(e => entryTime(e) >= now - days*DAY)
  return {...store,retentionDays:days,entries:compact(retained,now,days === null)}
}

export function compactHistoryStore(store,now = Date.now()) {
  return pruneHistory(store,now)
}

// Rates are USD per million tokens, either flat or per token category.
const rateKeys = {
  uncachedInput:['uncachedInput','input','inputPerMillion','uncachedInputPerMillion'],
  cacheRead:['cacheRead','cacheReadPerMillion'],
  cacheWrite:['cacheWrite','cacheWritePerMillion'],
  output:['output','outputPerMillion']
}
const rateFields = Object.values(rateKeys).flat()
function safeRate(rate) {
  if (isPrice(rate)) return rate
  if (!isRecord(rate)) return null
  const fields = rateFields.filter(key => isPrice(rate[key]))
  return fields.length ? Object.fromEntries(fields.map(key => [key,rate[key]])) : null
}

function estimate(entry, rate) {
  if (rate === null) return null
  if (isPrice(rate)) return tokens(entry) * rate / 1e6
  let cost = 0
  for (const [category,keys] of Object.entries(rateKeys)) {
    if (!entry[category]) continue
    const key = keys.find(k => Object.hasOwn(rate,k))
    if (!key) return null
    cost += entry[category] * rate[key]
  }
  return cost / 1e6
}

function attribution(bucket) {
  const ids = {}
  if (bucket.inferred === true && bucket.proven !== true) return ids
  for (const key of dimensions) {
    if (Object.hasOwn(bucket,key) && isIdentifier(bucket[key])) ids[key] = bucket[key]
  }
  return ids
}

function normalizeBucket(bucket, environmentId, observedAt) {
  if (!isRecord(bucket) || !isIdentifier(bucket.provider) || !validDay(bucket.day) || !isIdentifier(environmentId) ||
      (bucket.environmentId != null && bucket.environmentId !== environmentId)) return null
  const hourStart = hourIso(bucket.hourStart)
  if (bucket.hourStart != null && !hourStart) return null
  const native = bucket.totals ?? {}
  const entry = {
    environmentId, provider:bucket.provider, day:bucket.day, hourStart,
    model:isIdentifier(bucket.model) ? bucket.model : null, ...attribution(bucket), observedAt, freshness:'observed',
    uncachedInput:bucket.uncachedInput ?? native.uncachedInputTokens ?? 0,
    cacheRead:bucket.cacheRead ?? native.cachedInputTokens ?? 0,
    cacheWrite:bucket.cacheWrite ?? native.cacheCreationTokens ?? 0,
    output:bucket.output ?? native.outputTokens ?? 0,
    reasoningTokens:bucket.reasoningTokens ?? native.reasoningTokens ?? 0,
    reasoningIncludedInOutput:true
  }
  if (!validCounts(entry)) return null
  const rate = safeRate(bucket.costRate)
  if (rate !== null) entry.costRate = rate
  const incomplete = bucket.unpriced === true || bucket.unpricedRecords > 0 || bucket.costSource === 'unpriced'
  const cost = isPrice(bucket.costUsd) && !(incomplete && bucket.costUsd === 0) ? bucket.costUsd : null
  entry.reportedCostUsd = bucket.costSource === 'reported' ? cost : null
  const estimated = entry.reportedCostUsd === null ? cost ?? estimate(entry,rate) : null
  entry.estimatedCostUsd = isPrice(estimated) ? estimated : null
  entry.unpriced = incomplete || (entry.reportedCostUsd === null && entry.estimatedCostUsd === null)
  return entry
}

function validCounts(entry) {
  return counts.every(key => isCount(entry[key])) && isCount(tokens(entry)) && entry.reasoningTokens <= entry.output
}

function entryKey(e) {
  const slot = monthly(e) ? 'month' : e.throughHour != null ? 'subtotal' : e.hourStart
  return JSON.stringify([e.environmentId,e.provider,e.day,slot,e.model,e.projectId,e.threadId,e.accountId])
}

function mergeSnapshot(previous,entry) {
  if (!previous) return entry
  if (monthly(entry) && previous.archiveDays && entry.archiveDays) {
    if (!(previous.archiveDays & entry.archiveDays)) return combine(previous,entry)
    // Overlapping totals cannot be split by day. Keep the wider coverage (including
    // strict supersets), then the newer observation for equal or tied partial masks.
    const days = mask => mask.toString(2).replaceAll('0','').length
    const difference = days(entry.archiveDays) - days(previous.archiveDays)
    if (difference) return difference > 0 ? entry : previous
  }
  return (previous.observedAt ?? 0) <= (entry.observedAt ?? 0) ? entry : previous
}

function upsert(store, incoming, now, retentionDays) {
  // Repeated calendar snapshots must replace the same collapsed day, even after thread IDs expire.
  const oldDaily = e => authoritative(e) && entryTime(e) < now - 90*DAY
  const collapse = incoming.some(e => e.threadId && oldDaily(e))
  const existing = collapse ? pruneHistory(store,now,retentionDays).entries : healEntries(store.entries)
  const byKey = new Map(existing.map(e => [entryKey(e),e]))
  const snapshots = collapse ? [...incoming.filter(e=>!oldDaily(e)),
    ...compactHistoryEntries(incoming.filter(oldDaily),now,false)] : incoming
  for (const entry of snapshots) {
    const key = entryKey(entry)
    byKey.set(key,mergeSnapshot(byKey.get(key),entry))
  }
  return pruneHistory({...store, entries:[...byKey.values()], updatedAt:now},now,retentionDays)
}

export function mergeHistoryBuckets(store, buckets, {
  environmentId = store.environmentId, observedAt = Date.now(), retentionDays
} = {}) {
  if (environmentId !== store.environmentId || !isTime(observedAt)) return store
  const entries = buckets.map(b => normalizeBucket(b,environmentId,observedAt)).filter(Boolean)
  return upsert(store,entries,observedAt,retentionDays)
}

// Project backup data onto an explicit schema, including nested pricing fields.
const fields = ['environmentId','provider','day','hourStart','model',...counts,
  'reasoningIncludedInOutput','reportedCostUsd','estimatedCostUsd','unpriced','observedAt','freshness','restored']
function publicEntry(entry) {
  if (!isRecord(entry) || !isIdentifier(entry.provider) || !isIdentifier(entry.environmentId)) return null
  const result = attribution(entry)
  for (const key of fields) {
    const value = entry[key]
    if (value === null || ['number','boolean','string'].includes(typeof value)) result[key] = value
  }
  if (typeof result.hourStart === 'string') result.hourStart = hourIso(result.hourStart) ?? result.hourStart
  if (monthly(entry)) {
    result.granularity = 'month'
    if (isCount(entry.archiveDays)) result.archiveDays = entry.archiveDays
  } else if (isTime(entry.throughHour)) result.throughHour = entry.throughHour
  if (!isIdentifier(result.model)) result.model = null
  const rate = safeRate(entry.costRate)
  if (rate !== null) result.costRate = rate
  return result
}

const publicEntries = store => healEntries(store.entries).map(publicEntry).filter(Boolean)

export function exportHistoryJson(store, {now = Date.now()} = {}) {
  const extended = isForeverRetention(store.retentionDays) || store.entries.some(monthly)
  return JSON.stringify({schema:extended ? HISTORY_COMPACT_SCHEMA : HISTORY_SCHEMA, exportedAt:now,
    environmentId:isIdentifier(store.environmentId) ? store.environmentId : 'default',
    retentionDays:normalizeRetentionDays(store.retentionDays), entries:publicEntries(store)})
}

function validEntry(e) {
  // Backups from older versions may hold sub-hour instants. They are normalized on restore.
  if (!isRecord(e) || !isIdentifier(e.provider) || !validDay(e.day) || !isTime(e.observedAt) ||
      !(e.hourStart === null || (typeof e.hourStart === 'string' && hourIso(e.hourStart) !== null)) ||
      !(e.model === null || isIdentifier(e.model)) || !dimensions.every(k => !Object.hasOwn(e,k) || isIdentifier(e[k])) ||
      !validCounts(e) || e.reasoningIncludedInOutput !== true || typeof e.unpriced !== 'boolean' ||
      !isIdentifier(e.freshness) || (Object.hasOwn(e,'restored') && typeof e.restored !== 'boolean')) return false
  if (e.granularity !== undefined && (!monthly(e) || e.hourStart !== null || !e.day.endsWith('-01'))) return false
  if (e.archiveDays !== undefined && (!monthly(e) || !isCount(e.archiveDays) || !e.archiveDays || e.archiveDays > 0x7fffffff)) return false
  if (e.throughHour !== undefined && (monthly(e) || e.hourStart !== null || !isTime(e.throughHour) ||
      e.throughHour % HOUR || Math.abs(e.throughHour - Date.parse(e.day)) >= 2*DAY)) return false
  const costs = [e.reportedCostUsd,e.estimatedCostUsd]
  if (!costs.every(v => v === null || isPrice(v)) || (!e.unpriced && costs.every(v => v === null))) return false
  if (!Object.hasOwn(e,'costRate') || isPrice(e.costRate)) return true
  return isRecord(e.costRate) && Object.keys(e.costRate).length > 0 &&
    Object.entries(e.costRate).every(([key,value]) => rateFields.includes(key) && isPrice(value))
}

// Index zero means absent. Repeated observation times default to the store timestamp.
// The optional final value preserves the source calendar day for non-UTC hours,
// the last folded hour of a daily subtotal, or the coverage of a partial archive month.
export function encodeHistoryStore(store) {
  const d = [], c = [], labels = new Map(), rates = new Map()
  function index(value,list,map,key = value) {
    if (value == null) return 0
    if (!map.has(key)) map.set(key,list.push(value))
    return map.get(key)
  }
  const label = value => index(value,d,labels)
  const u = isTime(store.updatedAt) ? store.updatedAt : null
  const rows = []
  for (const e of publicEntries(store)) {
    if (e.environmentId !== store.environmentId || !validEntry(e)) throw new Error('Invalid history entry')
    const day = Date.parse(e.day) / DAY
    const hour = e.hourStart ? Date.parse(e.hourStart) / HOUR : null
    const slot = monthly(e) ? -2 : hour === null ? -1 : hour % 24
    const flags = +e.unpriced | (e.restored ? 2 : 0) | (e.freshness === 'historical' ? 4 : 0) |
      (e.reportedCostUsd !== null ? 8 : 0) | (e.estimatedCostUsd !== null ? 16 : 0)
    const detail = monthly(e) ? e.archiveDays : hour !== null ? Math.floor(hour/24)-day :
      e.throughHour != null ? e.throughHour/HOUR : null
    const row = [day,slot,label(e.provider),label(e.model),...dimensions.map(k => label(e[k])),
      ...counts.map(k => e[k]),flags,e.reportedCostUsd ?? 0,e.estimatedCostUsd ?? 0,
      e.observedAt === u ? null : e.observedAt/1000,index(e.costRate,c,rates,JSON.stringify(e.costRate)),detail]
    while (row.length > 13 && (row.at(-1) == null || (row.at(-1) === 0 && row.length !== 16))) row.pop()
    rows.push(row)
  }
  return {v:HISTORY_COMPACT_SCHEMA,e:isIdentifier(store.environmentId)?store.environmentId:'default',
    r:normalizeRetentionDays(store.retentionDays),u,d,...(c.length ? {c} : {}),rows}
}

function decodeRow(row,{e:environmentId,d,c=[],u}) {
  const invalid = () => {throw new Error('Invalid history row')}
  if (!Array.isArray(row) || row.length < 13 || row.length > 18) invalid()
  const [day,slot,provider,model,projectId,threadId,accountId,uncachedInput,cacheRead,cacheWrite,
    output,reasoningTokens,flags,reported=0,estimated=0,seconds,rate=0,detail] = row
  if (!isTime(day*DAY) || !isCount(day) || !Number.isInteger(slot) || slot < -2 || slot > 23 ||
      !isCount(flags) || flags > 31 || !isCount(rate) || rate > c.length ||
      ![provider,model,projectId,threadId,accountId].every(i => isCount(i) && i <= d.length) ||
      !isPrice(reported) || !isPrice(estimated) || (seconds != null && !Number.isFinite(seconds)) ||
      (detail != null && !Number.isSafeInteger(detail))) invalid()
  const entry = {environmentId,day:isoDay(day*DAY),provider:d[provider-1],model:d[model-1] ?? null,
    hourStart:null,uncachedInput,cacheRead,cacheWrite,output,reasoningTokens,reasoningIncludedInOutput:true,
    observedAt:seconds == null ? u : Math.round(seconds*1000),freshness:flags & 4 ? 'historical' : 'observed',
    unpriced:!!(flags & 1),reportedCostUsd:flags & 8 ? reported : null,estimatedCostUsd:flags & 16 ? estimated : null}
  if (flags & 2) entry.restored = true
  if (projectId) entry.projectId = d[projectId-1]
  if (threadId) entry.threadId = d[threadId-1]
  if (accountId) entry.accountId = d[accountId-1]
  if (rate) entry.costRate = c[rate-1]
  if (slot === -2) {
    entry.granularity = 'month'
    if (detail != null) entry.archiveDays = detail
  } else if (slot === -1) {
    if (detail != null) entry.throughHour = detail*HOUR
  } else {
    const time = (day+(detail ?? 0))*DAY + slot*HOUR
    if (!isTime(time)) invalid()
    entry.hourStart = new Date(time).toISOString()
  }
  if (!validEntry(entry)) invalid()
  return entry
}

export function decodeHistoryStore(raw) {
  if (raw?.schema === HISTORY_SCHEMA && Array.isArray(raw.entries) && isIdentifier(raw.environmentId) &&
      raw.entries.every(e => e?.environmentId === raw.environmentId)) {
    const store = normalizeHistoryStore(raw)
    if (!store.entries.every(validEntry)) throw new Error('Invalid legacy history')
    return store
  }
  if (raw?.v !== HISTORY_COMPACT_SCHEMA || !isIdentifier(raw.e) || !Array.isArray(raw.d) ||
      !raw.d.every(isIdentifier) || !Array.isArray(raw.rows) || !Array.isArray(raw.c ?? []) ||
      normalizeRetentionDays(raw.r) !== raw.r || !(raw.u === null || isTime(raw.u))) throw new Error('Invalid history store')
  return normalizeHistoryStore({schema:HISTORY_SCHEMA,environmentId:raw.e,retentionDays:raw.r,
    updatedAt:raw.u,entries:raw.rows.map(row => decodeRow(row,raw))})
}

export function estimateHistoryBytes(store) {
  const encoded = encodeHistoryStore(store)
  const size = data => new TextEncoder().encode(JSON.stringify(data)).length
  const {rows} = encoded
  return {bytes:size(encoded),rawJsonBytes:size(store),entries:rows.length,
    monthlyEntries:rows.filter(row => row[1] === -2).length,dailyEntries:rows.filter(row => row[1] === -1).length,
    hourlyEntries:rows.filter(row => row[1] >= 0).length}
}

export function restoreHistoryJson(currentStore, rawJson, {now = Date.now(), retentionDays} = {}) {
  const fail = error => ({ok:false,error,store:currentStore})
  if (typeof rawJson !== 'string') return fail('INVALID_JSON')
  let data
  try { data = JSON.parse(rawJson) } catch { return fail('INVALID_JSON') }
  if (data?.v === HISTORY_COMPACT_SCHEMA && data.schema === undefined) {
    try { data = {...decodeHistoryStore(data),exportedAt:now} } catch { return fail('INVALID_BACKUP') }
  }
  if (!isRecord(data) || ![HISTORY_SCHEMA,HISTORY_COMPACT_SCHEMA].includes(data.schema)) return fail('INVALID_SCHEMA')
  if (!isIdentifier(data.environmentId) || !Array.isArray(data.entries) || !isTime(data.exportedAt) ||
      !isTime(now) || normalizeRetentionDays(data.retentionDays) !== data.retentionDays) return fail('INVALID_BACKUP')
  if (data.environmentId !== currentStore.environmentId) return fail('ENVIRONMENT_MISMATCH')
  const entries = []
  for (const e of data.entries) {
    if (!validEntry(e)) return fail('INVALID_ENTRY')
    if (e.environmentId !== data.environmentId) return fail('ENVIRONMENT_MISMATCH')
    entries.push({...publicEntry(e),restored:true,freshness:'historical'})
  }
  return {ok:true,store:upsert(currentStore,entries,now,retentionDays)}
}

const csvHeader = 'day,hour_start,environment,provider,model,project,thread,account,uncached_input,cache_read,cache_write,output,reasoning_in_output,total_tokens,reported_cost_usd,estimated_cost_usd,unpriced,freshness'
function csvCell(value) {
  let text = String(value ?? '')
  if (/^[\t\r\n]|^\s*[=+@-]/.test(text)) text = "'" + text
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"','""') + '"' : text
}

export function exportHistoryCsv(store, options = {}) {
  const rows = publicEntries(store).map(e => [
    e.day,e.hourStart,e.environmentId,e.provider,e.model,e.projectId,e.threadId,e.accountId,
    e.uncachedInput,e.cacheRead,e.cacheWrite,e.output,e.reasoningTokens,tokens(e),
    e.reportedCostUsd,e.estimatedCostUsd,e.unpriced,e.freshness
  ].map(csvCell).join(','))
  return [csvHeader,...rows].join('\r\n') + '\r\n'
}

function emptyTotals() {
  return {tokens:0,input:0,output:0,cache:0,reasoningInOutput:0,
    reportedCostUsd:0,estimatedCostUsd:0,totalCostUsd:0,priced:false,unpriced:false,partialPrice:false}
}

function addUsage(total,e) {
  total.tokens += tokens(e)
  total.input += e.uncachedInput
  total.output += e.output
  total.cache += e.cacheRead + e.cacheWrite
  total.reasoningInOutput += e.reasoningTokens
  total.reportedCostUsd = sumPrice(total.reportedCostUsd,e.reportedCostUsd)
  total.estimatedCostUsd = sumPrice(total.estimatedCostUsd,e.estimatedCostUsd)
  total.totalCostUsd = sumPrice(total.reportedCostUsd,total.estimatedCostUsd)
  total.priced ||= e.reportedCostUsd !== null || e.estimatedCostUsd !== null
  total.unpriced ||= e.unpriced
  total.partialPrice = total.priced && total.unpriced
}

function addTo(map,key,entry) {
  if (!map.has(key)) map.set(key,{key,...emptyTotals()})
  addUsage(map.get(key),entry)
}

function firstDay(range,today,entries = []) {
  if (range === 'all') return entries.reduce((first,e) => e.day < first ? e.day : first,today)
  if (range === 'month') return monthStart(today)
  const midnight = Date.parse(today)
  const daysBack = range === 'week' ? (new Date(midnight).getUTCDay() + 6) % 7 :
    ({'7d':6,'30d':29,'90d':89,'365d':364}[range] ?? 0)
  return isoDay(midnight - daysBack * DAY)
}

// Exposed for tests and for callers that range-check against the same calendar start.
export const historyRangeStart = firstDay

export function queryHistory(store, {
  range = 'day', now = Date.now(), timeZone = 'UTC', driver = 'all', hiddenDrivers = [], groupBy = 'model'
} = {}) {
  const format = new Intl.DateTimeFormat('sv-SE',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'})
  const today = format.format(now)
  const entries = healEntries(store.entries)
  const start = firstDay(range,today,entries)
  const firstMonth = start.slice(0,7), lastMonth = today.slice(0,7)
  const inRange = (e,day) => monthly(e)
    ? e.day.slice(0,7) >= firstMonth && e.day.slice(0,7) <= lastMonth
    : (range === 'all' || day >= start) && day <= today
  const byMonth = (range === 'all' || range === '365d') &&
    (Date.parse(today)-Date.parse(start) >= 120*DAY || entries.some(e => monthly(e) && inRange(e,e.day)))
  const selected = canonicalDriver(driver)
  const hidden = new Set(hiddenDrivers.map(canonicalDriver))
  const field = ({project:'projectId',thread:'threadId',account:'accountId',provider:'provider',model:'model'})[groupBy]
  const totals = emptyTotals()
  const groups = new Map(), series = new Map()
  let unattributedTokens = 0

  // Daily and hourly snapshots of the same usage can coexist in the journal. Calendar queries use
  // day totals whenever a provider has any for that day, so the two views never add up. A rolling 24h
  // needs actual instants. Older stores may still hold sub-hour duplicates, so heal them first.
  const daily = new Set(), archives = new Map()
  if (range !== '24h') {
    for (const e of entries) {
      if (!inRange(e,e.day)) continue
      if (monthly(e)) archives.set(entryKey(e),e)
      else if (authoritative(e)) daily.add(dailyKey(e))
    }
  }
  for (const e of entries) {
    const provider = canonicalDriver(e.provider)
    if (e.environmentId !== store.environmentId || hidden.has(provider) || (selected !== 'all' && selected !== provider)) continue
    const instant = e.hourStart ? Date.parse(e.hourStart) : null
    if (instant !== null && instant > now) continue
    const day = instant === null ? e.day : format.format(instant)
    if (range === '24h') {
      if (instant === null || instant < now - DAY) continue
    } else {
      if (!inRange(e,day)) continue
      if ((instant !== null || e.throughHour != null) && daily.has(dailyKey(e,day))) continue
      if (archives.size && !monthly(e) && coversDay(archives.get(archiveKey(e)),e.day)) continue
    }
    const key = e[field]
    if (!key) unattributedTokens += tokens(e)
    addUsage(totals,e)
    addTo(groups,key || 'unattributed',e)
    addTo(series,range === '24h' ? e.hourStart : byMonth ? day.slice(0,7) : day,e)
  }
  const attributedTokens = totals.tokens - unattributedTokens
  return {range,groupBy,totals,
    groups:[...groups.values()].sort((a,b) => b.tokens - a.tokens),
    series:[...series.values()].sort((a,b) => a.key.localeCompare(b.key)),
    coverage:{unattributedTokens,attributedTokens,attributedCoverage:totals.tokens ? attributedTokens / totals.tokens : null}}
}
