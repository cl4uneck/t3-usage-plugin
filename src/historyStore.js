import {canonicalDriver,tokens} from './model.js'

export const HISTORY_SCHEMA = 1
export const DEFAULT_RETENTION_DAYS = 90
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
const retention = days => Number.isFinite(days) ? Math.max(7,Math.min(365,Math.trunc(days))) : DEFAULT_RETENTION_DAYS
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
    retentionDays:retention(retentionDays), entries:[], updatedAt:null}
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
    if (!previous || (previous.observedAt ?? 0) <= (next.observedAt ?? 0)) byKey.set(key,next)
  }
  return changed || !Array.isArray(entries) ? [...byKey.values()] : entries
}

// Idempotent. Returns the same store when it needs no repair.
export function normalizeHistoryStore(store) {
  const entries = healEntries(store?.entries)
  return entries === store?.entries ? store : {...store, entries}
}

export function pruneHistory(store, now = Date.now(), retentionDays = store.retentionDays) {
  const days = retention(retentionDays)
  const cutoff = now - days * DAY
  return {...store, retentionDays:days, entries:healEntries(store.entries).filter(e => Date.parse(e.hourStart ?? e.day) >= cutoff)}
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
  return JSON.stringify([e.environmentId,e.provider,e.day,e.hourStart,e.model,e.projectId,e.threadId,e.accountId])
}

function upsert(store, incoming, now, retentionDays) {
  const byKey = new Map(healEntries(store.entries).map(e => [entryKey(e),e]))
  for (const entry of incoming) {
    const key = entryKey(entry)
    const previous = byKey.get(key)
    if (!previous || previous.observedAt <= entry.observedAt) byKey.set(key,entry)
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
  if (!isIdentifier(result.model)) result.model = null
  const rate = safeRate(entry.costRate)
  if (rate !== null) result.costRate = rate
  return result
}

const publicEntries = store => healEntries(store.entries).map(publicEntry).filter(Boolean)

export function exportHistoryJson(store, {now = Date.now()} = {}) {
  return JSON.stringify({schema:HISTORY_SCHEMA, exportedAt:now,
    environmentId:isIdentifier(store.environmentId) ? store.environmentId : 'default',
    retentionDays:store.retentionDays, entries:publicEntries(store)})
}

function validEntry(e) {
  // Backups from older versions may hold sub-hour instants. They are normalized on restore.
  if (!isRecord(e) || !isIdentifier(e.provider) || !validDay(e.day) || !isTime(e.observedAt) ||
      !(e.hourStart === null || (typeof e.hourStart === 'string' && hourIso(e.hourStart) !== null)) ||
      !(e.model === null || isIdentifier(e.model)) || !dimensions.every(k => !Object.hasOwn(e,k) || isIdentifier(e[k])) ||
      !validCounts(e) || e.reasoningIncludedInOutput !== true || typeof e.unpriced !== 'boolean' ||
      !isLabel(e.freshness) || (Object.hasOwn(e,'restored') && typeof e.restored !== 'boolean')) return false
  const costs = [e.reportedCostUsd,e.estimatedCostUsd]
  if (!costs.every(v => v === null || isPrice(v)) || (!e.unpriced && costs.every(v => v === null))) return false
  if (!Object.hasOwn(e,'costRate') || isPrice(e.costRate)) return true
  return isRecord(e.costRate) && Object.keys(e.costRate).length > 0 &&
    Object.entries(e.costRate).every(([key,value]) => rateFields.includes(key) && isPrice(value))
}

export function restoreHistoryJson(currentStore, rawJson, {now = Date.now(), retentionDays} = {}) {
  const fail = error => ({ok:false,error,store:currentStore})
  if (typeof rawJson !== 'string') return fail('INVALID_JSON')
  let data
  try { data = JSON.parse(rawJson) } catch { return fail('INVALID_JSON') }
  if (!isRecord(data) || data.schema !== HISTORY_SCHEMA) return fail('INVALID_SCHEMA')
  if (!isIdentifier(data.environmentId) || !Array.isArray(data.entries) || !isTime(data.exportedAt) ||
      !isTime(now) || retention(data.retentionDays) !== data.retentionDays) return fail('INVALID_BACKUP')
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
  total.reportedCostUsd += e.reportedCostUsd ?? 0
  total.estimatedCostUsd += e.estimatedCostUsd ?? 0
  total.totalCostUsd = total.reportedCostUsd + total.estimatedCostUsd
  total.priced ||= e.reportedCostUsd !== null || e.estimatedCostUsd !== null
  total.unpriced ||= e.unpriced
  total.partialPrice = total.priced && total.unpriced
}

function addTo(map,key,entry) {
  if (!map.has(key)) map.set(key,{key,...emptyTotals()})
  addUsage(map.get(key),entry)
}

function firstDay(range,today) {
  if (range === 'month') return today.slice(0,8) + '01'
  const midnight = Date.parse(today)
  const daysBack = range === 'week' ? (new Date(midnight).getUTCDay() + 6) % 7 :
    ({'7d':6,'30d':29,'90d':89}[range] ?? 0)
  return isoDay(midnight - daysBack * DAY)
}

// Exposed for tests and for callers that range-check against the same calendar start.
export const historyRangeStart = firstDay

export function queryHistory(store, {
  range = 'day', now = Date.now(), timeZone = 'UTC', driver = 'all', hiddenDrivers = [], groupBy = 'model'
} = {}) {
  const format = new Intl.DateTimeFormat('sv-SE',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'})
  const today = format.format(now)
  const start = firstDay(range,today)
  const selected = canonicalDriver(driver)
  const hidden = new Set(hiddenDrivers.map(canonicalDriver))
  const field = ({project:'projectId',thread:'threadId',account:'accountId',provider:'provider',model:'model'})[groupBy]
  const totals = emptyTotals()
  const groups = new Map(), series = new Map()
  let unattributedTokens = 0

  // Daily and hourly snapshots of the same usage can coexist in the journal. Calendar queries use
  // day totals whenever a provider has any for that day, so the two views never add up. A rolling 24h
  // needs actual instants. Older stores may still hold sub-hour duplicates, so heal them first.
  const entries = healEntries(store.entries)
  const dailyKey = (e, day) => JSON.stringify([e.environmentId,canonicalDriver(e.provider),day])
  const daily = new Set()
  if (range !== '24h') {
    for (const e of entries) if (!e.hourStart && e.day >= start && e.day <= today) daily.add(dailyKey(e,e.day))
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
      if (day < start || day > today) continue
      if (instant !== null && daily.has(dailyKey(e,day))) continue
    }
    const key = e[field]
    if (!key) unattributedTokens += tokens(e)
    addUsage(totals,e)
    addTo(groups,key || 'unattributed',e)
    addTo(series,range === '24h' ? e.hourStart : day,e)
  }
  const attributedTokens = totals.tokens - unattributedTokens
  return {range,groupBy,totals,
    groups:[...groups.values()].sort((a,b) => b.tokens - a.tokens),
    series:[...series.values()].sort((a,b) => a.key.localeCompare(b.key)),
    coverage:{unattributedTokens,attributedTokens,attributedCoverage:totals.tokens ? attributedTokens / totals.tokens : null}}
}
