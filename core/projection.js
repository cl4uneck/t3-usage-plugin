import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto'

// Input is one normalized, versioned environment. IDs are public aliases. The
// publisher owns measurement timestamps, group membership and policy, never the caller.
const id = /^[A-Za-z0-9_-]{1,64}$/
const identifier = value => typeof value === 'string' && id.test(value)
const percent = value => Number.isFinite(value) && value >= 0 && value <= 100
const oneOf = (...values) => value => values.includes(value)
const checks = {
  status: oneOf('enabled', 'disabled', 'missing'),
  period: oneOf('session', 'weekly', 'monthly', 'other'),
  complexity: oneOf('low', 'medium', 'high'),
  range: oneOf('24h', '7d', '30d', '90d'),
  allowPaid: value => typeof value === 'boolean',
  minRemainingPercent: percent,
  limit: value => Number.isInteger(value) && value >= 1 && value <= 100,
  cursor: value => typeof value === 'string' && value.length > 0 && value.length <= 512
}
const page = ['limit', 'cursor']
const target = ['provider', 'account', 'group']
const advice = ['role', 'complexity']
const options = ['model', 'allowPaid', 'minRemainingPercent']
const operations = {
  quotas: {scope:'quota:read', tool:'get_provider_limits', optional:[...target, 'period', ...page]},
  resets: {scope:'quota:read', tool:'get_reset_times', optional:[...target, ...page]},
  recommendations: {scope:'advice:read', tool:'recommend_provider', required:advice, optional:options},
  budget: {scope:'advice:read', tool:'check_delegation_budget', required:[...advice, ...target], optional:options},
  providers: {scope:'inventory:read', tool:'list_providers', optional:page},
  accounts: {scope:'inventory:read', tool:'list_available_accounts', optional:['provider', 'status', ...page]},
  forecast: {scope:'quota:read', tool:'predict_quota_exhaustion', flag:'allowHistory', optional:[...target, ...page]},
  usage: {scope:'usage:read', tool:'get_usage_summary', flag:'allowHistory', required:['range'], optional:['driver', 'model', ...page]},
  agents: {scope:'agents:read', tool:'get_agent_usage', flag:'allowAgents', required:['run'], optional:page},
  health: {scope:'health:read'},
  snapshot: {scope:'display:read', flag:'allowSnapshot'},
  events: {scope:'display:read', flag:'allowSnapshot'}
}
const contains = (list, value) => Array.isArray(list) && list.includes(value)
const permitted = (list, value) => list === undefined || contains(list, value)
const failure = (status, code, message) => ({ok:false, status, error:{code, message}})
const forbidden = () => failure(403, 'FORBIDDEN', 'Access denied.')
const invalid = () => failure(400, 'BAD_REQUEST', 'Invalid query parameters.')

// The six profile fields select the default operations. Explicit profile lists
// can further restrict both transports. Only a trusted run binding opens agents.
function authorized(name, permissions) {
  const {scope, tool, flag} = operations[name]
  return contains(permissions?.scopes, scope) &&
    Array.isArray(permissions.allowedEnvironments) && permissions.allowedEnvironments.some(identifier) &&
    (!flag || permissions[flag] === true) &&
    (name !== 'agents' || (Array.isArray(permissions.allowedRuns) && permissions.allowedRuns.some(identifier))) &&
    permitted(permissions.allowedOperations, name) && (!tool || permitted(permissions.allowedTools, tool))
}

export function listVisibleMcpTools(permissions) {
  return Object.keys(operations).filter(name => operations[name].tool && authorized(name, permissions))
    .map(name => operations[name].tool)
}

export function invokeMcpTool(tool, args, snapshot, permissions) {
  const name = Object.keys(operations).find(key => operations[key].tool && operations[key].tool === tool)
  return name ? query(name, snapshot, args, permissions) : invalid()
}

function validParams({required = [], optional = []}, params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false
  const keys = Object.keys(params)
  const mandatory = ['environment', ...required]
  return mandatory.every(key => keys.includes(key)) && keys.every(key =>
    (mandatory.includes(key) || optional.includes(key)) && (checks[key] ?? identifier)(params[key]))
}

const unique = values => [...new Set(values)]
const compare = (...keys) => (a, b) => {
  for (const key of keys) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  return 0
}
const matches = (row, params, keys) => keys.every(key => params[key] === undefined || row[key] === params[key])
const visible = (row, env) => !row.hidden && (row.environment === undefined || row.environment === env)
const time = value => typeof value === 'string' ? Date.parse(value) : NaN
const amount = value => Number.isFinite(value) && value >= 0 ? value : null
const count = value => Number.isSafeInteger(value) ? amount(value) : null

// Cursors carry no filters or identities. Authenticate the offset against the
// effective profile, operation, filters and publisher generation on every read.
const cursorKey = randomBytes(32)
function paginate(rows, name, params, permissions, snapshot, now) {
  const {limit = 25, cursor, ...filters} = params
  const sorted = object => Object.keys(object).sort().map(key => [key, object[key]])
  const context = JSON.stringify([name, sorted(filters), sorted(permissions), snapshot.epoch, snapshot.sequence])
  function encode(offset, expires) {
    const prefix = offset + '.' + expires
    return prefix + '.' + createHmac('sha256', cursorKey).update(context).update(prefix).digest('base64url')
  }
  let offset = 0
  if (cursor) {
    const [position, expiry] = cursor.split('.')
    offset = Number(position)
    if (!Number.isSafeInteger(offset) || offset <= 0 || !Number.isSafeInteger(Number(expiry)) ||
        !/^\d+\.\d+\.[\w-]{43}$/.test(cursor)) return invalid()
    const expected = Buffer.from(encode(offset, Number(expiry)))
    const actual = Buffer.from(cursor)
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected) ||
        now >= Number(expiry) || offset >= rows.length)
      return failure(409, 'CURSOR_EXPIRED', 'Restart pagination.')
  }
  const end = offset + limit
  return {data:rows.slice(offset, end), nextCursor:end < rows.length ? encode(end, now + 300_000) : null}
}

function deadline(row, context) {
  return Math.min(time(row.validUntil), time(row.checkedAt) + context.freshnessMs)
}

function qualityOf(row, context) {
  const {now, online} = context
  if (row.quality !== 'fresh') return row.quality ?? 'unavailable'
  if (!(time(row.checkedAt) <= now) || !(deadline(row, context) > time(row.checkedAt)) ||
      time(row.checkedAt) <= time(row.reenabledAt)) return 'unverified'
  if (!online || deadline(row, context) <= now) return 'stale'
  if (row.resetState === 'unconfirmed' || time(row.resetsAt) <= now) return 'expired'
  return 'fresh'
}

function projectWindow(key, item, context) {
  const {now} = context
  const {period, unit, checkedAt = null, resetsAt = null} = item
  const identity = {...key, window:item.window}
  const quality = qualityOf(item, context)
  const limit = unit === 'percent' ? 100 : amount(item.limit)
  const raw = amount(item.remaining)
  const remaining = limit !== null && raw > limit ? null : raw
  const remainingPercent = unit === 'percent' ? remaining :
    remaining !== null && limit > 0 ? remaining / limit * 100 : null
  const quota = {...identity, period, quality, unit, remaining, limit, remainingPercent, checkedAt, resetsAt}
  const due = item.resetState === 'unconfirmed' || time(resetsAt) <= now
  const observedAt = item.observedAt ?? null
  const confirmed = time(observedAt) <= now && ['cycle_changed', 'available_again'].includes(item.resetState)
  const state = due ? 'unconfirmed' : confirmed ? item.resetState : resetsAt ? 'scheduled' : 'unknown'
  const reset = {...identity, expectedAt:resetsAt, observedAt, state, basis:item.basis ?? 'unknown'}
  const samples = count(item.forecast?.samples) ?? 0
  const depletionAt = quality === 'fresh' && remaining !== 0 && samples > 1 ? item.forecast?.depletionAt ?? null : null
  const risk = quality === 'fresh' && item.forecast?.risk === true ? true :
    depletionAt && resetsAt ? time(depletionAt) < time(resetsAt) : null
  const reasons = risk === true ? ['at_risk'] : risk === false ? [] :
    [quality !== 'fresh' ? 'stale' : remaining === 0 ? 'exhausted' : 'insufficient_history']
  const forecast = {...identity, checkedAt, depletionAt, risk, samples, reasons}
  return {quota, reset, forecast, validUntil:Math.min(deadline(item, context), time(resetsAt) || Infinity)}
}

function projectGroup(account, group, context) {
  const {online, env} = context
  const key = {provider:account.provider, account:account.account, group:group.group}
  const items = group.windows.filter(row => visible(row, env)).sort(compare('window'))
  const windows = items.map(row => projectWindow(key, row, context))
  const reasons = []
  if (account.status !== 'enabled') reasons.push(account.status)
  if (!online) reasons.push(context.source === 'disconnected' ? 'disconnected' : 'no_source')
  if (account.quality !== 'fresh') reasons.push(account.quality === 'stale' ? 'stale' : 'unverified')
  if (context.coverage !== 'complete' || group.partial || !group.requiredWindows?.length ||
      !group.requiredWindows.every(key => items.some(item => item.window === key)) ||
      items.length !== group.windows.length || new Set(items.map(item => item.window)).size !== items.length)
    reasons.push('partial')
  for (const {quota, forecast} of windows) {
    if (quota.quality !== 'fresh') {
      reasons.push(quota.quality === 'expired' ? 'reset_due' : quota.quality === 'stale' ? 'stale' : 'unverified')
    } else if (quota.remaining === 0) reasons.push('exhausted')
    else if (quota.remainingPercent === null) reasons.push('unknown_limit')
    if (forecast.risk) reasons.push('at_risk')
  }
  const issues = unique(reasons)
  for (const {quota} of windows) {
    quota.eligible = !issues.length
    quota.reasons = issues
  }
  const minimum = !issues.some(reason => uncertain.includes(reason)) && windows.length &&
    windows.every(w => w.quota.remainingPercent !== null) ?
    Math.min(...windows.map(w => w.quota.remainingPercent)) : null
  const expires = Math.min(context.expires, context.adviceDeadline, account.deadline, ...windows.map(w => w.validUntil))
  return {key, policyKey:{...key, account:account.id}, windows, reasons:issues, minimum, expires}
}

function inventory(snapshot, params, permissions, context, name) {
  const accounts = []
  const groups = []
  const rows = (snapshot.accounts ?? []).filter(row => visible(row, context.env))
  for (const row of rows) {
    const {provider, status, checkedAt = null} = row
    // Only a separately approved, contract-safe display alias can replace the opaque ID.
    const account = permissions.allowAccountNames === true && name !== 'snapshot' && identifier(row.displayAlias)
      ? row.displayAlias : row.account
    const quality = qualityOf(row, context)
    const entry = {provider, account, status, quality, checkedAt}
    if (!matches(entry, params, ['provider', 'account', 'status'])) continue
    accounts.push(entry)
    if (name === 'accounts') continue
    for (const group of row.groups ?? []) {
      if (visible(group, context.env) && matches(group, params, ['group']))
        groups.push(projectGroup({...entry, id:row.account, deadline:deadline(row, context)}, group, context))
    }
  }
  return {accounts:accounts.sort(compare('provider', 'account')), groups:groups.sort((a,b) => compare(...target)(a.key,b.key))}
}

const uncertain = ['stale', 'unverified', 'partial', 'unknown_limit', 'reset_due', 'no_source', 'disconnected']
function decide(groups, policy, params, now) {
  const policyVersion = policy?.version ?? null
  const negative = (verdict, reasons, minimumRemainingPercent = null) =>
    ({verdict, candidate:null, minimumRemainingPercent, reasons, policyVersion, validUntil:null})
  if (!policyVersion || !policy.routes) return negative('unknown', ['policy_missing'])
  if (!groups.length) return negative('blocked', ['no_candidates'])
  const threshold = Math.max(policy.minRemainingPercent ?? 25, params.minRemainingPercent ?? 25)
  const candidates = []
  const blocked = []
  const unknown = []
  for (const group of groups) {
    const route = policy.routes.find(r => matches(group.policyKey, r, target) && contains(r.roles, params.role) &&
      contains(r.complexities, params.complexity) && (!params.model || contains(r.models, params.model)))
    if (!route) blocked.push('incompatible')
    else if (route.paid === true && !(policy.allowPaid === true && params.allowPaid)) blocked.push('paid')
    else if (group.reasons.some(reason => !uncertain.includes(reason))) blocked.push(...group.reasons)
    else if (route.paid !== true && route.paid !== false) unknown.push('price_unknown')
    else if (group.reasons.length) unknown.push(...group.reasons)
    else if (!(group.expires > now)) unknown.push('stale')
    else if (group.minimum <= threshold) blocked.push('below_threshold')
    else candidates.push({...group, priority:route.priority ?? 0})
  }
  if (!candidates.length) {
    const minimum = groups.length === 1 ? groups[0].minimum : null
    return unknown.length ? negative('unknown', unique(unknown), minimum) : negative('blocked', unique(blocked), minimum)
  }
  candidates.sort((a,b) => a.priority - b.priority || b.minimum - a.minimum || compare(...target)(a.key,b.key))
  const best = candidates[0]
  return {verdict:'eligible', candidate:best.key, minimumRemainingPercent:best.minimum, reasons:[],
    policyVersion, validUntil:new Date(best.expires).toISOString()}
}

function display(accounts, groups, issues) {
  const data = {accounts:accounts.slice(0, 100), quotas:[], resets:[]}
  if (accounts.length > 100) issues.push('partial')
  for (const {key, windows} of groups) {
    if (!data.accounts.some(row => matches(row, key, ['provider', 'account'])) ||
        data.quotas.length + windows.length > 100) {
      issues.push('partial')
      break
    }
    for (const item of windows) {
      data.quotas.push(item.quota)
      data.resets.push(item.reset)
    }
  }
  return data
}

function select(name, snapshot, params, permissions, context, issues) {
  const {env, online} = context
  if (name === 'health') return {state:online && context.coverage === 'complete' ? 'ready' : 'degraded', contract:1}
  if (name === 'events') return {epoch:snapshot.epoch, sequence:snapshot.sequence,
    kind:!online ? 'offline' : snapshot.resync ? 'resync' : 'changed'}
  if (name === 'providers') return (snapshot.providers ?? []).filter(row => visible(row, env))
    .map(({provider, driver, capabilities}) => ({provider, driver, capabilities:[...capabilities]}))
    .sort(compare('provider'))
  if (name === 'agents') {
    const run = (snapshot.agents ?? []).filter(row => row.run === params.run &&
      (row.environment === undefined || row.environment === env))
    const rows = run.filter(row => !row.hidden)
    // A parent total can disclose hidden descendants even when their rows are removed.
    const parents = new Map(run.map(row => [row.agent, row.parent]))
    const incomplete = new Set()
    for (const row of run) {
      if (!row.hidden && row.complete === true) continue
      let id = row.agent
      while (id && !incomplete.has(id)) {
        incomplete.add(id)
        id = parents.get(id)
      }
    }
    if (!rows.length || rows.some(row => row.attribution !== 'exact' || incomplete.has(row.agent))) issues.push('no_attribution')
    const ids = new Set(rows.map(row => row.agent))
    return rows.map(({agent, parent, role, ownTokens, inclusiveTokens, attribution}) =>
      ({agent, parent:ids.has(parent) ? parent : null, role, ownTokens:count(ownTokens),
        inclusiveTokens:incomplete.has(agent) ? null : count(inclusiveTokens),
        attribution:incomplete.has(agent) && attribution === 'exact' ? 'partial' : attribution}))
      .sort(compare('agent'))
  }
  if (name === 'usage') {
    const accounts = (snapshot.accounts ?? []).filter(row => visible(row, env))
    const rows = (snapshot.usage ?? []).filter(row => visible(row, env) && matches(row, params, ['range', 'driver', 'model']) &&
      row.sources?.length && row.sources.every(source => accounts.some(account =>
        matches(account, source, ['provider', 'account']) && source.provider && source.account && visible(source, env))))
    if (!rows.length) issues.push('insufficient_history')
    if (rows.some(row => row.pricing !== 'estimated')) issues.push('price_unknown')
    return rows.map(({driver, model, start, end, uncachedInput, cacheRead, cacheWrite, output, estimatedUsd, pricing}) =>
      ({driver, model, start, end, uncachedInput:count(uncachedInput), cacheRead:count(cacheRead),
        cacheWrite:count(cacheWrite), output:count(output), estimatedUsd:amount(estimatedUsd), pricing}))
      .sort(compare('start', 'driver', 'model'))
  }
  const {accounts, groups} = inventory(snapshot, params, permissions, context, name)
  if (name === 'accounts') {
    if (accounts.some(row => row.quality === 'stale')) issues.push('stale')
    return accounts
  }
  for (const group of groups) issues.push(...group.reasons.filter(reason => uncertain.includes(reason)))
  if (name === 'snapshot') return display(accounts, groups, issues)
  if (name === 'budget' || name === 'recommendations') {
    const result = decide(groups, snapshot.policy, params, context.now)
    if (result.reasons.includes('stale')) issues.push('stale')
    return result
  }
  const items = groups.flatMap(group => group.windows)
  if (name === 'quotas') return items.map(item => item.quota).filter(row => matches(row, params, ['period']))
  if (name === 'resets') return items.map(item => item.reset)
  for (const {forecast} of items) if (forecast.risk === null) issues.push(...forecast.reasons)
  return items.map(item => item.forecast)
}

function projectionContext(snapshot, env, now) {
  const expires = time(snapshot.expiresAt)
  const source = snapshot.source === 'online' && !(expires > now) ? 'disconnected' : snapshot.source ?? 'unknown'
  return {env, now, expires, source, online:source === 'online', coverage:snapshot.coverage ?? 'unavailable',
    freshnessMs:snapshot.freshnessMs ?? Infinity, adviceDeadline:time(snapshot.generatedAt) + 60_000}
}

const object = value => value && typeof value === 'object' && !Array.isArray(value)
const scoped = row => object(row) && (row.environment === undefined || identifier(row.environment)) &&
  (row.hidden === undefined || typeof row.hidden === 'boolean')
const measured = row => scoped(row) &&
  ['checkedAt', 'validUntil', 'resetsAt', 'reenabledAt', 'observedAt'].every(key =>
    row[key] == null || Number.isFinite(time(row[key]))) &&
  (row.quality == null || ['fresh', 'stale', 'awaiting', 'unverified', 'expired', 'unavailable'].includes(row.quality))
const validWindow = row => measured(row) && identifier(row.window) && checks.period(row.period) &&
  ['percent', 'usd', 'credits', 'tokens', 'requests'].includes(row.unit) &&
  [row.remaining, row.limit].every(value => value == null || amount(value) !== null) &&
  (row.unit !== 'percent' || row.remaining == null || percent(row.remaining))
const validGroup = row => scoped(row) && identifier(row.group) &&
  (row.requiredWindows == null || (Array.isArray(row.requiredWindows) && row.requiredWindows.every(identifier))) &&
  Array.isArray(row.windows) && row.windows.every(validWindow)
const validAccount = row => measured(row) && identifier(row.provider) && identifier(row.account) &&
  (row.instanceId == null || identifier(row.instanceId)) &&
  (row.loginGen == null || count(row.loginGen) !== null || identifier(row.loginGen)) &&
  checks.status(row.status) && Array.isArray(row.groups ?? []) && (row.groups ?? []).every(validGroup)

// Validate the normalized model at the transport boundary. Embedded rows and
// display envelopes are never a substitute for the authoritative accounts.
export function validSnapshot(snapshot) {
  return object(snapshot) && identifier(snapshot.environment) && Array.isArray(snapshot.accounts) &&
    (snapshot.source == null || ['online', 'disconnected', 'unknown', 'offline'].includes(snapshot.source)) &&
    (snapshot.coverage == null || ['complete', 'partial', 'unavailable'].includes(snapshot.coverage)) &&
    snapshot.accounts.every(validAccount) && (snapshot.quotas === undefined ||
      (Array.isArray(snapshot.quotas) && snapshot.quotas.every(validWindow))) &&
    (snapshot.freshnessMs == null || amount(snapshot.freshnessMs) !== null) &&
    ['expiresAt', 'generatedAt'].every(key => snapshot[key] == null || Number.isFinite(time(snapshot[key]))) &&
    (snapshot.providers == null || (Array.isArray(snapshot.providers) && snapshot.providers.every(row =>
      scoped(row) && identifier(row.provider) && identifier(row.driver) && Array.isArray(row.capabilities)))) &&
    ['agents', 'usage'].every(key => snapshot[key] == null ||
      (Array.isArray(snapshot[key]) && snapshot[key].every(row => scoped(row) && (key !== 'usage' ||
        (Array.isArray(row.sources) && row.sources.every(scoped)))))) &&
    (snapshot.policy?.routes == null || (Array.isArray(snapshot.policy.routes) && snapshot.policy.routes.every(object)))
}

function activeAccounts(snapshot, environment) {
  if (!identifier(environment) || snapshot?.environment !== environment || snapshot.hidden ||
      !Array.isArray(snapshot.accounts)) return []
  const providers = Array.isArray(snapshot.providers) && snapshot.providers.length ?
    new Set(snapshot.providers.filter(row => scoped(row) && visible(row, environment)).map(row => row.provider)) : null
  return snapshot.accounts.filter(row => validAccount(row) && row.status === 'enabled' && visible(row, environment) &&
    (!providers || providers.has(row.provider)))
}

export function projectAlertRows(snapshot, {now = snapshot?.now ?? Date.now()} = {}) {
  const env = snapshot?.environment
  const context = projectionContext(snapshot ?? {}, env, now)
  const rows = []
  for (const account of activeAccounts(snapshot, env)) {
    for (const group of account.groups ?? []) {
      if (!visible(group, env)) continue
      const key = {provider:account.provider, account:account.account, group:group.group}
      for (const item of group.windows) {
        if (!visible(item, env)) continue
        const {quota} = projectWindow(key, item, context)
        rows.push({...quota, environmentId:env, instanceId:account.instanceId ?? account.account,
          loginGen:account.loginGen ?? 0, windowKey:item.window,
          live:context.online && quota.quality === 'fresh' && qualityOf(account, context) === 'fresh'})
      }
    }
  }
  return rows
}

// Internal input for driver aggregation. Copy only display fields. In
// particular, never pass through publisher-supplied rows, aliases or context.
export function projectObsSnapshot(snapshot, {environment = snapshot?.environment, now = snapshot?.now ?? Date.now()} = {}) {
  const accounts = activeAccounts(snapshot, environment)
  const context = projectionContext(snapshot ?? {}, environment, now)
  const projected = inventory({accounts}, {}, {}, context, 'snapshot')
  const providers = (Array.isArray(snapshot?.providers) ? snapshot.providers : [])
    .filter(row => scoped(row) && visible(row, environment) && identifier(row.driver) &&
      accounts.some(account => account.provider === row.provider))
    .map(({provider, driver}) => ({provider, driver}))
  const quotas = projected.groups.flatMap(group => group.windows.map(({quota}) => quota))
  const resets = quotas.map(({provider, account, group, window, resetsAt, quality}) =>
    ({provider, account, group, window, expectedAt:resetsAt, quality}))
  const fresh = context.online && quotas.length && [...projected.accounts, ...quotas].every(row => row.quality === 'fresh')
  return {meta:{environment, source:context.source, freshness:fresh ? 'fresh' : 'stale'}, providers,
    data:{accounts:projected.accounts, quotas, resets}}
}

function query(name, snapshot, input, permissions) {
  if (!authorized(name, permissions)) return forbidden()
  if (!validParams(operations[name], input)) return invalid()
  const params = {...input}
  const env = params.environment
  if (!contains(permissions.allowedEnvironments, env) || snapshot?.environment !== env ||
      (name === 'agents' && !contains(permissions.allowedRuns, params.run))) return forbidden()
  // A frozen clock lets a publisher replay a specific version in contract tests.
  const now = snapshot.now ?? Date.now()
  const context = projectionContext(snapshot, env, now)
  const {online, source, coverage} = context
  const issues = online ? [] : [source === 'disconnected' ? 'disconnected' : 'no_source']
  if (coverage !== 'complete') issues.push('partial')
  const rows = select(name, snapshot, params, permissions, context, issues)
  const unavailable = coverage === 'unavailable' ||
    (name === 'forecast' && rows.length > 0 && rows.every(row => row.risk === null)) ||
    ((name === 'usage' || name === 'agents') && !rows.length)
  const page = Array.isArray(rows) ? paginate(rows, name, params, permissions, snapshot, now) : {data:rows, nextCursor:null}
  if (page.error) return page
  const {epoch, sequence, generatedAt} = snapshot
  const freshness = !online || issues.includes('stale') || issues.includes('reset_due') ? 'stale' :
    unavailable || issues.includes('unverified') ? 'unavailable' : 'fresh'
  const meta = {schemaVersion:1, snapshotVersion:epoch + ':' + sequence, generatedAt, freshness,
    coverage:unavailable ? 'unavailable' : issues.length ? 'partial' : 'complete',
    partial:unavailable || issues.length > 0, environment:env, epoch, sequence, source,
    reasons:unique(issues), nextCursor:page.nextCursor}
  return {ok:true, meta, data:page.data}
}

// Internal diagnostics and ok are outside the closed REST/MCP response schema.
// SSE uses queryEvents(...).data directly, with no envelope.
export function toContractResponse({meta, data}) {
  const {schemaVersion, environment, epoch, sequence, generatedAt, source, coverage, reasons, nextCursor} = meta
  return {meta:{version:schemaVersion, environment, epoch, sequence, generatedAt, source, coverage, reasons, nextCursor}, data}
}

export const queryHealth = (state, permissions) => query('health', state, {environment:state?.environment}, permissions)
export const queryProviders = (snapshot, params, permissions) => query('providers', snapshot, params, permissions)
export const queryAccounts = (snapshot, params, permissions) => query('accounts', snapshot, params, permissions)
export const queryQuotas = (snapshot, params, permissions) => query('quotas', snapshot, params, permissions)
export const queryResets = (snapshot, params, permissions) => query('resets', snapshot, params, permissions)
export const queryForecast = (snapshot, params, permissions) => query('forecast', snapshot, params, permissions)
export const queryUsage = (snapshot, params, permissions) => query('usage', snapshot, params, permissions)
export const queryAgents = (snapshot, params, permissions) => query('agents', snapshot, params, permissions)
export const queryRecommendations = (snapshot, params, permissions) => query('recommendations', snapshot, params, permissions)
export const queryBudget = (snapshot, params, permissions) => query('budget', snapshot, params, permissions)
export const querySnapshot = (snapshot, params, permissions) => query('snapshot', snapshot, params, permissions)
export const queryEvents = (snapshot, params, permissions) => query('events', snapshot, params, permissions)

export function buildContractFixture() {
  const generatedAt = '2026-12-17T09:00:00Z'
  const measured = {checkedAt:generatedAt, validUntil:'2026-12-17T09:02:00Z', quality:'fresh'}
  function profile(provider, account, displayAlias, group, weekly) {
    return {provider, account, displayAlias, status:'enabled', ...measured, groups:[
      {group, requiredWindows:['5h', 'weekly'], windows:[
        {...measured, window:'5h', period:'session', unit:'percent', remaining:100,
          resetsAt:'2026-12-17T12:00:00Z', basis:'provider', forecast:{samples:1}},
        {...measured, window:'weekly', period:'weekly', unit:'percent', remaining:weekly,
          resetsAt:'2026-12-21T09:00:00Z', basis:'provider', forecast:{samples:1}}
      ]}
    ]}
  }
  const secondary = profile('p2', 'a2', 'Lab', 'standard', 75)
  Object.assign(secondary.groups[0].windows[0], {unit:'requests', limit:200, remaining:120,
    forecast:{samples:8, depletionAt:'2026-12-17T16:00:00Z'}})
  const usage = (start, end, output) => ({range:'24h', driver:'antigravity', model:'gemini', start, end,
    uncachedInput:130, cacheRead:70, cacheWrite:0, output, estimatedUsd:null, pricing:'unknown',
    sources:[{provider:'p1', account:'a1'}]})
  const route = (provider, group, priority) => ({provider, group, priority, models:[group],
    roles:['reviewer', 'worker'], complexities:['low', 'medium', 'high'], paid:false})
  return {environment:'local', epoch:'e1', sequence:42, generatedAt, now:time(generatedAt),
    source:'online', expiresAt:'2026-12-17T09:01:30Z', freshnessMs:120_000, coverage:'complete',
    providers:[
      {provider:'p1', driver:'antigravity', capabilities:['limits', 'usage', 'resets', 'forecast']},
      {provider:'p2', driver:'local', capabilities:['limits', 'resets', 'forecast', 'agents']}
    ],
    accounts:[profile('p1', 'a1', 'Studio', 'gemini', 0), secondary],
    usage:[
      usage('2026-12-17T08:00:00Z', generatedAt, 40),
      usage('2026-12-17T07:00:00Z', '2026-12-17T08:00:00Z', 19)
    ],
    agents:[
      {run:'run1', agent:'lead', parent:null, role:'lead', ownTokens:240, inclusiveTokens:350, complete:true, attribution:'exact'},
      {run:'run1', agent:'child', parent:'lead', role:'child', ownTokens:110, inclusiveTokens:110, complete:true, attribution:'exact'}
    ],
    policy:{version:'v1', minRemainingPercent:25, allowPaid:false,
      routes:[route('p1', 'gemini', 1), route('p2', 'standard', 2)]}}
}
