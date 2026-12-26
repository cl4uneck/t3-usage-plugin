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
