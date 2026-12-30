const minute = 60_000
const maxLogEntries = 500
const maxSeenKeys = 2000

export const DEFAULT_ALERT_CONFIG = Object.freeze({
  enabled: true,
  systemNotify: false,
  includeAccountNames: false,
  thresholds: Object.freeze([20, 10]),
  depletedOnly: false,
  resetLeadMinutes: Object.freeze([30, 15, 5]),
  notifyExpectedReset: true,
  notifyConfirmedRecovery: true,
  quietHours: Object.freeze({enabled: false, start: '23:00', end: '08:00'}),
  selectedTargets: null
})

export function alertEventKey({environmentId, instanceId, loginGen, group, windowKey, cycleId, eventType, offset}) {
  return JSON.stringify([environmentId, instanceId, loginGen, group, windowKey, cycleId, eventType, offset])
}

export function createAlertState() {
  return {windows: {}, seen: {}, log: []}
}

// Clearing visible history must not re-arm a timer or retry a failed delivery.
export function clearAlertLog(state) {
  return {...state, log: []}
}

export function recordDeliveryResult(state, key, status, reason) {
  if (status !== 'delivered' && status !== 'failed') throw new TypeError('Invalid delivery status')
  const log = state.log.map(entry => {
    if (entry.key !== key || entry.status !== 'recorded' || !entry.systemNotify) return entry
    return status === 'failed' ? {...entry, status, reason} : {...entry, status}
  })
  return {...state, log}
}

function isQuiet(hours, now) {
  if (!hours.enabled || hours.start === hours.end) return false
  const local = new Date(now)
  const time = [local.getHours(), local.getMinutes()].map(n => String(n).padStart(2, '0')).join(':')
  return hours.start < hours.end
    ? time >= hours.start && time < hours.end
    : time >= hours.start || time < hours.end
}

function timestamp(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : value
  return Number.isFinite(ms) ? ms : null
}

// Flat rows carry the five target identifiers plus remaining, checkedAt, resetAt
// and optional cycleId. Grouped tracking rows instead carry groups[].windows[].
// Each selectedTargets entry matches the target fields it specifies.
function* observations(rows, config) {
  for (const row of rows) {
    if (!row || row.enabled === false || row.disabled || row.missing || (row.status && row.status !== 'enabled')) continue
    const instanceId = row.instanceId ?? row.id
    if (!instanceId) continue
    const account = {environmentId: row.environmentId, instanceId, loginGen: row.loginGen ?? 0}
    if (config.includeAccountNames) account.accountName = row.accountName ?? row.name
    for (const group of row.groups ?? [{name: row.group, windows: [row]}]) {
      for (const win of group.windows) {
        const windowKey = win.windowKey ?? win.key
        if (windowKey == null) continue
        const target = {...account, group: group.name, windowKey}
        if (config.selectedTargets != null && !config.selectedTargets.some(filter =>
          Object.entries(filter).every(([key, value]) => target[key] === value))) continue
        const remaining = 'remainingPercent' in win ? win.remainingPercent :
          win.remaining ?? (Number.isFinite(win.used) ? 100 - win.used : null)
        yield {
          target,
          cycleId: win.cycleId,
          remaining: Number.isFinite(remaining) && remaining >= 0 && remaining <= 100 ? remaining : null,
          resetAt: timestamp(win.resetAt ?? win.resetsAt ?? win.reset),
          checkedAt: timestamp(win.checkedAt ?? win.checked ?? row.checkedAt ?? row.checked),
          live: row.live !== false && win.fresh !== false && !win.stale && win.savedAt == null
        }
      }
    }
  }
}

function scheduleReset(plan, now, config, seen, emit, recovered) {
  const {cycleId, resetAt} = plan
  if (resetAt == null || (config.depletedOnly && plan.remaining !== 0)) return
  const reminder = offset => ({...plan.target, cycleId, resetAt, eventType: 'pre-reset', offset})
  const due = config.resetLeadMinutes.filter(offset =>
    resetAt - offset * minute <= now && !seen[alertEventKey(reminder(offset))])
  const expected = {...plan.target, cycleId, resetAt, eventType: 'expected-reset'}
  if (now >= resetAt) {
    if (!recovered && config.notifyExpectedReset) emit(expected)
    seen[alertEventKey(expected)] = true
  } else if (due.length && !seen[alertEventKey(expected)]) {
    const event = reminder(due.at(-1))
    emit(due.length === 1 ? event : {...event, eventType: 'pre-reset-summary', offsets: due})
  }
  // Consume every covered offset, including those combined into a single summary.
  for (const offset of due) seen[alertEventKey(reminder(offset))] = true
}

function evaluateWindow(previous, row, now, config, seen, emit) {
  const {target, remaining, checkedAt} = row
  const expired = previous?.resetAt != null && now >= previous.resetAt
  // A late, pre-deadline sample cannot establish the new cycle's baseline.
  const fresh = row.live && remaining != null && (checkedAt == null
    ? previous?.checkedAt == null
    : checkedAt <= now && (!expired || checkedAt >= previous.resetAt) &&
      (previous?.checkedAt == null || checkedAt > previous.checkedAt))
  if (!fresh && previous) {
    scheduleReset({...previous, target}, now, config, seen, emit, false)
    return previous
  }

  const resetAt = row.resetAt
  const before = previous?.remaining
  const thresholds = config.thresholds
  const rose = fresh && before != null && remaining > before
  const crossedUp = rose && (before === 0 || thresholds.some(t => before <= t && remaining > t))
  // Without a provider cycle or deadline, a recovery starts a new local cycle.
  const generation = (previous?.generation ?? 0) + (crossedUp && row.cycleId == null && resetAt == null ? 1 : 0)
  const cycleId = row.cycleId ?? resetAt ?? `rolling-${generation}`
  const current = {cycleId, resetAt, generation, remaining: fresh ? remaining : null, checkedAt: fresh ? checkedAt : null}
  const recovered = config.notifyConfirmedRecovery && rose && checkedAt != null &&
    (config.depletedOnly ? before === 0 : expired || crossedUp)
  if (recovered) {
    emit({...target, cycleId: previous.cycleId, eventType: 'confirmed-recovery', remaining, checkedAt})
  }
  if (expired && resetAt !== previous.resetAt) {
    scheduleReset({...previous, target}, now, config, seen, emit, recovered)
  }
  scheduleReset({...current, target}, now, config, seen, emit, recovered)

  if (fresh && before != null && remaining < before) {
    const crossed = thresholds.filter(t => before > t && remaining <= t)
    if (crossed.length) {
      const offset = crossed.at(-1)
      const eventType = offset === thresholds.at(-1) ? 'critical' : 'warn'
      emit({...target, cycleId, eventType, offset, remaining, checkedAt})
    }
  }
  return current
}

// Supply the complete snapshot on each tick. Pending events and groups are for
// the panel. One sender persists state before delivering groups with systemNotify.
// now, checkedAt and resetAt use epoch milliseconds. Quiet hours use local wall time.
export function evaluateAlerts(state, snapshotRows, config, now) {
  const settings = {...DEFAULT_ALERT_CONFIG, ...config}
  settings.quietHours = {...DEFAULT_ALERT_CONFIG.quietHours, ...config?.quietHours}
  const descending = values => [...new Set(values.filter(Number.isFinite))].sort((a, b) => b - a)
  settings.thresholds = settings.depletedOnly ? [0] : descending(settings.thresholds).filter(t => t >= 0 && t <= 100)
  settings.resetLeadMinutes = descending(settings.resetLeadMinutes).filter(t => t > 0)
  const quiet = isQuiet(settings.quietHours, now)
  const seen = {...state.seen}
  const windows = {}
  const log = [...state.log]
  const pendingEvents = []
  const groups = new Map()

  function emit(event) {
    const key = alertEventKey(event)
    if (seen[key]) return
    seen[key] = true
    const systemNotify = !quiet && settings.systemNotify === true
    const entry = {...event, key, at: now, status: quiet ? 'suppressed-quiet' : 'recorded', systemNotify}
    log.push(entry)
    if (quiet) return
    pendingEvents.push(entry)
    const {environmentId, instanceId, loginGen} = event
    const id = JSON.stringify([environmentId, instanceId, loginGen])
    if (!groups.has(id)) groups.set(id, {environmentId, instanceId, loginGen, systemNotify, events: []})
    groups.get(id).events.push(entry)
  }

  if (settings.enabled) {
    for (const row of observations(snapshotRows, settings)) {
      const {environmentId, instanceId, loginGen, group, windowKey} = row.target
      const id = JSON.stringify([environmentId, instanceId, loginGen, group, windowKey])
      windows[id] = evaluateWindow(windows[id] ?? state.windows[id], row, now, settings, seen, emit)
    }
  }
  if (log.length > maxLogEntries) log.splice(0, log.length - maxLogEntries)
  const seenKeys = Object.keys(seen)
  if (seenKeys.length > maxSeenKeys) {
    for (const key of seenKeys.slice(0, seenKeys.length - maxSeenKeys)) delete seen[key]
  }
  return {state: {windows, seen, log}, pendingEvents, groupedNotifications: [...groups.values()], log}
}

export const clearAlertJournal = clearAlertLog

function parseKey(key, length) {
  try {
    const parts = JSON.parse(key)
    if (Array.isArray(parts) && parts.length === length && parts.every(value =>
      value == null || Number.isFinite(value) || (typeof value === 'string' && value.length <= 256))) return parts
  } catch { /* Ignore corrupt persisted entries. */ }
}

export function hydrateAlertState(raw) {
  const state = createAlertState()
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { return state }
  }
  if (!raw || typeof raw !== 'object') return state
  for (const [key, value] of Object.entries(raw.windows ?? {})) {
    if (!parseKey(key, 5) || !value || !Number.isSafeInteger(value.generation) || value.generation < 0 ||
        !(typeof value.cycleId === 'string' || Number.isFinite(value.cycleId)) ||
        ![value.resetAt, value.checkedAt, value.remaining].every(v => v === null || Number.isFinite(v)) ||
        value.remaining < 0 || value.remaining > 100) continue
    const {cycleId, resetAt, generation, remaining, checkedAt} = value
    state.windows[key] = {cycleId, resetAt, generation, remaining, checkedAt}
  }
  for (const [key, value] of Object.entries(raw.seen ?? {}).slice(-maxSeenKeys)) {
    if (value === true && parseKey(key, 8)) state.seen[key] = true
  }
  const fields = ['environmentId', 'instanceId', 'loginGen', 'group', 'windowKey', 'cycleId',
    'eventType', 'offset', 'remaining', 'checkedAt', 'resetAt', 'key', 'at', 'status', 'systemNotify', 'reason']
  if (Array.isArray(raw.log)) for (const entry of raw.log.slice(-maxLogEntries)) {
    if (!entry || !Number.isFinite(entry.at) || !parseKey(entry.key, 8) || alertEventKey(entry) !== entry.key ||
        !['recorded', 'delivered', 'failed', 'suppressed-quiet'].includes(entry.status)) continue
    const safe = Object.fromEntries(fields.filter(key => Object.hasOwn(entry, key) &&
      (entry[key] == null || ['number', 'string', 'boolean'].includes(typeof entry[key]))).map(key => [key, entry[key]]))
    if (Array.isArray(entry.offsets)) safe.offsets = entry.offsets.filter(Number.isFinite)
    state.log.push(safe)
  }
  return state
}

// Return a detached JSON-compatible value, without optional private labels.
export function serializeAlertState(state) {
  return hydrateAlertState(state)
}

export function cancelAccountAlerts(state, accountKey) {
  const match = key => {
    const [environmentId, instanceId, loginGen] = JSON.parse(key)
    return accountKey === instanceId || accountKey === JSON.stringify([environmentId, instanceId, loginGen])
  }
  return {...state, windows:Object.fromEntries(Object.entries(state.windows).filter(([key]) => !match(key)))}
}

// A restored baseline is useful for deadlines and deduplication only. It must
// never be considered evidence that a quota has recovered.
export function restoredAlertRows(state) {
  return Object.entries(state.windows).map(([key, value]) => {
    const [environmentId, instanceId, loginGen, group, windowKey] = JSON.parse(key)
    return {...value, environmentId, instanceId, loginGen, group, windowKey, live:false}
  })
}

export function plannedAlerts(state, rows, config = {}) {
  const settings = {...DEFAULT_ALERT_CONFIG, ...config}
  const hours = {...DEFAULT_ALERT_CONFIG.quietHours, ...config.quietHours}
  const plans = new Map()
  if (!settings.enabled) return []
  for (const row of observations(rows, settings)) {
    const {environmentId, instanceId, loginGen, group, windowKey} = row.target
    const account = [environmentId, instanceId, loginGen]
    const plan = state.windows[JSON.stringify([...account, group, windowKey])] ?? row
    const {resetAt, cycleId = resetAt} = plan
    if (resetAt == null || (settings.depletedOnly && plan.remaining !== 0)) continue
    const expected = {...row.target, cycleId, eventType:'expected-reset'}
    if (state.seen[alertEventKey(expected)]) continue
    function add(event, at) {
      const key = alertEventKey(event)
      if (state.seen[key] || !Number.isFinite(at)) return
      plans.set(key, {key, accountKey:JSON.stringify(account), at, eventType:event.eventType,
        systemNotify:settings.systemNotify === true && !isQuiet(hours, at)})
    }
    for (const offset of settings.resetLeadMinutes) {
      if (Number.isFinite(offset) && offset > 0)
        add({...expected, eventType:'pre-reset', offset}, resetAt - offset * minute)
    }
    if (settings.notifyExpectedReset) add(expected, resetAt)
  }
  return [...plans.values()].sort((a, b) => a.at - b.at)
}

export function getNextEvaluationTime(state, rows, config, now = Date.now()) {
  const next = plannedAlerts(state, rows, config)[0]
  return next ? Math.max(now, next.at) : null
}
