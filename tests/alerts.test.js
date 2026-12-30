import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_ALERT_CONFIG, alertEventKey, clearAlertLog, createAlertState,
  evaluateAlerts, recordDeliveryResult, serializeAlertState, hydrateAlertState, getNextEvaluationTime,
  cancelAccountAlerts, clearAlertJournal, restoredAlertRows
} from '../core/alerts.js'

const minute = 60_000
const start = Date.UTC(2026, 0, 15, 12)
const at = minutes => start + minutes * minute
const target = {environmentId: 'local', instanceId: 'one', loginGen: 1, group: 'A', windowKey: '5h'}
const row = (remaining, extra) => ({...target, accountName: 'Private label', remaining, ...extra})
const timed = (remaining, minutes, extra) => row(remaining, {resetAt: at(60), checkedAt: at(minutes), ...extra})
const types = result => result.pendingEvents.map(event => event.eventType)
const run = (rows, minutes = 0, state = createAlertState(), config = {}) =>
  evaluateAlerts(state, rows, config, at(minutes))

test('21 → 20 warns once, stays private and leaves the input state intact', () => {
  const initial = run([row(21)])
  const saved = JSON.stringify(initial.state)
  const result = run([row(20)], 1, initial.state)
  assert.deepEqual(types(result), ['warn'])
  assert.equal(result.pendingEvents[0].offset, 20)
  assert.equal(result.groupedNotifications[0].systemNotify, false)
  assert.doesNotMatch(JSON.stringify(result), /Private label/)
  assert.equal(JSON.stringify(initial.state), saved)
  assert.deepEqual(types(run([row(20)], 2, result.state)), [])
  const optedIn = run([row(20)], 1, initial.state, {includeAccountNames: true})
  assert.equal(optedIn.log[0].accountName, 'Private label')
})

test('21 → 8 emits only critical, repeated 8 is silent, recovery re-arms a rolling window', () => {
  const initial = run([row(21)])
  const low = run([row(8)], 1, initial.state)
  assert.deepEqual(types(low), ['critical'])
  assert.equal(low.log[0].offset, 10)
  const replay = run([row(8)], 2, JSON.parse(JSON.stringify(low.state)))
  assert.deepEqual(types(replay), [])
  const high = run([row(21)], 3, replay.state)
  const again = run([row(8)], 4, high.state)
  assert.deepEqual(types(again), ['critical'])
  assert.notEqual(again.log[1].key, low.log[0].key)
})

test('a provider cycle allows each threshold once, then a new cycle re-arms it', () => {
  const observe = (remaining, cycleId, state) => run([row(remaining, {cycleId})], 0, state)
  const high = observe(21, 'first')
  const low = observe(20, 'first', high.state)
  const critical = observe(9, 'first', low.state)
  assert.deepEqual(critical.log.map(e => e.eventType), ['warn', 'critical'])
  const bounce = observe(21, 'first', critical.state)
  assert.deepEqual(types(observe(20, 'first', bounce.state)), [])
  const reset = observe(21, 'second', bounce.state)
  assert.deepEqual(types(observe(20, 'second', reset.state)), ['warn'])
})

test('custom thresholds are independent of display colors and depletion requires an exact zero', () => {
  const first = run([row(50)])
  const config = {thresholds: [4, 40, 40]}
  const warn = run([row(35)], 1, first.state, config)
  assert.deepEqual(types(warn), ['warn'])
  assert.equal(warn.log[0].offset, 40)
  assert.deepEqual(DEFAULT_ALERT_CONFIG.thresholds, [20, 10])
  const near = run([row(0.01)], 2, first.state, {depletedOnly: true})
  assert.deepEqual(types(near), [])
  assert.deepEqual(types(run([row(0)], 3, near.state, {depletedOnly: true})), ['critical'])
})

test('5h and 7d have independent keys and group by account, including tracked rows', () => {
  const account = (id, used) => ({
    id, name: 'Private label', status: 'enabled', live: true, environmentId: 'local', loginGen: 1,
    groups: [{name: 'A', windows: ['5h', '7d'].map(key => ({key, used}))}]
  })
  const first = run([account('one', 79), account('two', 79)])
  const rows = [account('one', 80), account('two', 80)]
  const result = run(rows, 1, first.state)
  assert.equal(new Set(result.pendingEvents.map(e => e.key)).size, 4)
  assert.equal(result.groupedNotifications.length, 2)
  assert.deepEqual(result.groupedNotifications[0].events.map(e => e.windowKey), ['5h', '7d'])
  const selected = run(rows, 1, first.state, {selectedTargets: [target]})
  assert.deepEqual(types(selected), ['warn'])
  assert.equal(selected.log[0].instanceId, 'one')
  assert.equal(selected.log[0].windowKey, '5h')
})

test('schedule keys distinguish every component, even when identifiers contain separators', () => {
  const event = {...target, cycleId: 0, eventType: 'pre-reset', offset: 15}
  const key = alertEventKey(event)
  assert.equal(key, alertEventKey({...event, at: at(1)}))
  for (const field of Object.keys(event)) {
    assert.notEqual(key, alertEventKey({...event, [field]: 'changed'}))
  }
  assert.notEqual(alertEventKey({...event, group: 'a|b', windowKey: 'c'}),
    alertEventKey({...event, group: 'a', windowKey: 'b|c'}))
})

test('reminders use absolute deadlines and survive clock changes, restart and log clearing', () => {
  const rows = [timed(0, 0)]
  let {state} = run(rows)
  for (const offset of [30, 15, 5]) {
    const result = run(rows, 60 - offset, state)
    assert.deepEqual(types(result), ['pre-reset'])
    assert.equal(result.pendingEvents[0].offset, offset)
    state = JSON.parse(JSON.stringify(result.state))
  }
  state = clearAlertLog(state)
  assert.deepEqual(state.log, [])
  for (const minutes of [29, 30, 45, 55]) {
    const replay = run(rows, minutes, state)
    assert.deepEqual(replay.log, [])
    state = replay.state
  }
})

test('sleep past three reminders gives one summary before reset, or only the outcome afterward', () => {
  const rows = [timed(0, 0)]
  const initial = run(rows)
  const woke = run(rows, 57, initial.state)
  assert.deepEqual(types(woke), ['pre-reset-summary'])
  assert.deepEqual(woke.log[0].offsets, [30, 15, 5])
  assert.deepEqual(types(run(rows, 58, woke.state)), [])
  const late = run(rows, 80, initial.state)
  assert.deepEqual(types(late), ['expected-reset'])
  assert.deepEqual(types(run(rows, 55, late.state)), [])
  const restored = run([timed(64, 80, {resetAt: at(180)})], 80, initial.state)
  assert.deepEqual(types(restored), ['confirmed-recovery'])
})

test('moving a deadline forward cancels the old plan without claiming a recovery', () => {
  const first = run([timed(0, 0)])
  const extended = [timed(0, 10, {resetAt: at(120)})]
  let {state} = run(extended, 10, first.state)
  for (const time of [30, 45, 55, 60]) {
    const result = run(extended, time, state)
    assert.deepEqual(result.log, [])
    state = result.state
  }
  const next = run(extended, 90, state)
  assert.deepEqual(types(next), ['pre-reset'])
  assert.equal(next.log[0].resetAt, at(120))
})

test('a deadline is an expectation, only a newer live measurement can confirm a recovery', () => {
  const initial = run([timed(0, 0)])
  const expected = run([timed(0, 0, {live: false})], 60, initial.state)
  assert.deepEqual(types(expected), ['expected-reset'])
  let state = expected.state
  for (const snapshot of [timed(64, 0), timed(64, 59), timed(64, 61, {stale: true}), timed(0, 62)]) {
    const result = run([snapshot], 62, state)
    assert.deepEqual(types(result), [])
    state = result.state
  }
  const confirmed = run([timed(64, 64, {resetAt: at(180)})], 64, state)
  assert.deepEqual(types(confirmed), ['confirmed-recovery'])
  assert.equal(confirmed.log.length, 2)
  assert.equal(confirmed.log[1].remaining, 64)
  assert.deepEqual(types(run([timed(65, 65, {resetAt: at(180)})], 65, confirmed.state)), [])
})

test('expected and confirmed notifications can be switched off independently', () => {
  const initial = run([timed(0, 0)])
  const recoveryOnly = {notifyExpectedReset: false}
  const due = run([timed(0, 0)], 60, initial.state, recoveryOnly)
  assert.deepEqual(due.log, [])
  assert.deepEqual(types(run([timed(70, 63)], 63, due.state, recoveryOnly)), ['confirmed-recovery'])
  const timerOnly = run([timed(70, 63)], 63, initial.state, {notifyConfirmedRecovery: false})
  assert.deepEqual(types(timerOnly), ['expected-reset'])
})

test('depleted-only timers ignore nonzero cached windows and their subsequent increase', () => {
  const config = {depletedOnly: true}
  const initial = run([timed(0.01, 0)], 0, createAlertState(), config)
  const cached = run([timed(0.01, 0, {live: false})], 45, initial.state, config)
  const next = run([timed(70, 62, {resetAt: at(120)})], 62, cached.state, config)
  assert.deepEqual(next.log, [])
})

test('quiet hours suppress external delivery at the start, including across midnight', () => {
  const config = {systemNotify: true, quietHours: {enabled: true}}
  const first = run([row(21)])
  for (const [hour, quiet] of [[22, false], [23, true], [0, true], [7, true], [8, false]]) {
    const now = new Date(2026, 0, 15, hour).getTime()
    const result = evaluateAlerts(first.state, [row(20)], config, now)
    assert.equal(result.log[0].status, quiet ? 'suppressed-quiet' : 'recorded')
    assert.equal(result.groupedNotifications.length, quiet ? 0 : 1)
    assert.equal(result.log[0].systemNotify, !quiet)
    assert.deepEqual(types(evaluateAlerts(result.state, [row(20)], config, now + 12 * 60 * minute)), [])
  }
})

test('disabled, absent and missing accounts emit nothing, even with a known overdue reset', () => {
  const first = run([timed(21, 0)])
  for (const rows of [[], ...[{status: 'disabled'}, {status: 'missing'}, {enabled: false}].map(
    flags => [timed(0, 60, flags)])]) {
    assert.deepEqual(run(rows, 60, first.state).log, [])
  }
  assert.deepEqual(run([timed(0, 60)], 60, first.state, {enabled: false}).log, [])
})

test('a new login inherits neither the previous schedule nor the threshold history', () => {
  const high = run([timed(21, 0)])
  const low = run([timed(8, 1)], 1, high.state)
  const next = run([row(21, {loginGen: 2})], 60, low.state)
  assert.deepEqual(types(next), [])
  const drop = run([row(8, {loginGen: 2})], 61, next.state)
  assert.deepEqual(types(drop), ['critical'])
  assert.notEqual(drop.log[0].key, drop.log[1].key)
})

test('keys are recorded before delivery, and a failed delivery remains in history without retries', () => {
  const first = run([row(21)])
  const config = {systemNotify: true}
  const result = run([row(20)], 1, first.state, config)
  const [event] = result.pendingEvents
  assert.equal(event.status, 'recorded')
  assert.equal(result.groupedNotifications[0].systemNotify, true)
  const failed = recordDeliveryResult(result.state, event.key, 'failed', 'permission denied')
  assert.equal(result.log[0].status, 'recorded')
  assert.equal(failed.log[0].reason, 'permission denied')
  assert.deepEqual(types(run([row(20)], 2, failed, config)), [])
  const next = run([row(10)], 3, failed, config)
  const delivered = recordDeliveryResult(next.state, next.pendingEvents[0].key, 'delivered')
  assert.deepEqual(delivered.log.map(e => e.status), ['failed', 'delivered'])
  assert.equal(delivered.log[0].reason, 'permission denied')
})

test('alert log and seen keys are bounded to prevent unbounded memory growth', () => {
  let state = createAlertState()
  for (let i = 1; i <= 2100; i++) {
    const cycleId = 'c' + i
    const high = evaluateAlerts(state, [row(21, {cycleId})], {}, at(i))
    const low = evaluateAlerts(high.state, [row(20, {cycleId})], {}, at(i))
    state = low.state
  }
  assert.equal(state.log.length, 500)
  assert.equal(state.log[0].cycleId, 'c1601')
  assert.equal(state.log.at(-1).cycleId, 'c2100')
  assert.equal(Object.keys(state.seen).length, 2000)
  assert.equal(state.seen[alertEventKey({...target, cycleId: 'c1', eventType: 'warn', offset: 20})], undefined)
  assert.equal(state.seen[alertEventKey({...target, cycleId: 'c2100', eventType: 'warn', offset: 20})], true)
})

test('restored plans reconcile sleep, honor selection and never persist account labels', () => {
  const rows = [timed(0, 0)]
  const initial = run(rows)
  assert.equal(getNextEvaluationTime(initial.state, rows, {}, at(0)), at(30))
  const asleep = hydrateAlertState(JSON.stringify(serializeAlertState(initial.state)))
  assert.deepEqual(asleep, initial.state)
  assert.equal(getNextEvaluationTime(asleep, rows, {}, at(57)), at(57))
  const woke = run(restoredAlertRows(asleep), 57, asleep, {includeAccountNames:true})
  assert.deepEqual(types(woke), ['pre-reset-summary'])
  const copy = serializeAlertState(woke.state)
  assert.deepEqual(copy.log[0].offsets, [30, 15, 5])
  assert.doesNotMatch(JSON.stringify(copy), /Private label/)
  const cleared = clearAlertJournal(hydrateAlertState(copy))
  assert.deepEqual(cleared.log, [])
  assert.equal(getNextEvaluationTime(cleared, rows, {}, at(57)), at(60))
  assert.equal(getNextEvaluationTime(cleared, rows, {selectedTargets:[]}, at(57)), null)
  assert.equal(getNextEvaluationTime(cleared, rows, {enabled:false}, at(57)), null)
  const done = run(rows, 60, cleared)
  assert.deepEqual(types(done), ['expected-reset'])
  assert.equal(getNextEvaluationTime(done.state, rows, {}, at(60)), null)
  const cancelled = cancelAccountAlerts(cleared, JSON.stringify(['local', 'one', 1]))
  assert.deepEqual(restoredAlertRows(cancelled), [])
  assert.deepEqual(hydrateAlertState({windows:{bad:{}}, seen:{junk:true}, log:[null]}), createAlertState())
  assert.deepEqual(hydrateAlertState('{'), createAlertState())
})
