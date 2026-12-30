import {mkdirSync} from 'node:fs'
import {readFile} from 'node:fs/promises'
import {dirname} from 'node:path'
import {acquireExclusiveLock} from './store.js'
import {validSnapshot} from '../core/projection.js'

// A local bridge to a measured snapshot, never a provider poll. A successful
// file read or a changed file timestamp says nothing about measurement age.
export function createJsonFileSource({filePath, maxAgeMs = 120_000, now = Date.now} = {}) {
  if (!filePath || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) throw new Error('Invalid local source')
  return {id:'local-file', kind:'bridge', async collect({signal} = {}) {
    const snapshot = JSON.parse(await readFile(filePath, {encoding:'utf8', signal}))
    if (!validSnapshot(snapshot) || typeof snapshot.epoch !== 'string' ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(snapshot.epoch) ||
        !Number.isSafeInteger(snapshot.sequence) || snapshot.sequence < 0 ||
        (snapshot.snapshotVersion !== undefined && snapshot.snapshotVersion !== snapshot.sequence))
      throw new Error('Invalid local snapshot')
    const at = now()
    const samples = snapshot.accounts.filter(row => !row.hidden && row.status === 'enabled' &&
      (row.environment === undefined || row.environment === snapshot.environment))
      .flatMap(row => [row, ...(row.groups ?? []).flatMap(group => group.windows)])
    if (!samples.length || samples.some(row => {
      const checked = Date.parse(row.checkedAt)
      return !(checked <= at && checked > at - maxAgeMs)
    })) throw new Error('Missing or stale measurement')
    delete snapshot.now
    snapshot.freshnessMs = Math.min(snapshot.freshnessMs ?? Infinity, maxAgeMs)
    return snapshot
  }}
}

// One owner in this companion process, including manually triggered polls.
// Sources are explicit {id, collect({signal})} adapters returning JSON readings.
let owner = null

export function createCollector({
  sources = [], intervalMs = 30_000, enabled = true, onSnapshot, onError, onOffline, lockPath,
} = {}) {
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
    throw new RangeError('Invalid collection interval')
  }
  const lastSuccess = new Map()
  const adapters = sources.map(source => {
    const {id} = source
    if (!id || typeof id !== 'string' || lastSuccess.has(id) || typeof source.collect !== 'function') {
      throw new TypeError('Each source needs a unique id and collect function')
    }
    lastSuccess.set(id, null)
    return {id, collect: source.collect.bind(source)}
  })
  const identity = Symbol('collector')
  let running = false
  let timer, controller, inFlight
  let snapshotVersion = 0
  let failures = 0
  let releaseFile

  function acquire() {
    if (owner === identity) return
    if (owner && owner !== identity) throw new Error('Collector already active')
    if (lockPath) {
      mkdirSync(dirname(lockPath), {recursive:true, mode:0o700})
      releaseFile = acquireExclusiveLock(lockPath, {busy:'Collector already active'})
    }
    owner = identity
  }

  function release() {
    if (owner !== identity) return
    owner = null
    releaseFile?.()
    releaseFile = undefined
  }

  async function report(error, id) {
    try { await onError?.(error, id) } catch { /* Diagnostics cannot stop polling. */ }
  }

  async function poll(signal) {
    const readings = []
    for (const {id, collect} of adapters) {
      if (signal.aborted) return
      try {
        const reading = await collect({signal})
        if (signal.aborted) return
        if (reading == null) throw new Error('Missing reading')
        const lastSuccessAt = new Date().toISOString()
        readings.push({id, reading: structuredClone(reading), lastSuccessAt, error: null})
      } catch (error) {
        if (signal.aborted) return
        readings.push({id, reading: null, lastSuccessAt: lastSuccess.get(id), error: 'source_failed'})
        await report(error, id)
      }
    }
    if (signal.aborted) return
    for (const source of readings) lastSuccess.set(source.id, source.lastSuccessAt)
    const snapshot = {snapshotVersion: ++snapshotVersion, generatedAt: new Date().toISOString(), sources: readings}
    let failed = readings.length > 0 && readings.every(row => row.error)
    try { await onSnapshot?.(snapshot) } catch (error) {
      failed = true
      await report(error)
    }
    failures = failed ? failures + 1 : 0
    if (!signal.aborted && failures > 0 && failures <= 2) {
      try { await onOffline?.({failures, status:failures === 1 ? 'stale' : 'offline'}) }
      catch (error) { await report(error) }
    }
    return snapshot
  }

  function triggerOnce() {
    if (!enabled) return Promise.resolve()
    if (inFlight) return inFlight
    acquire()
    clearTimeout(timer)
    controller = new AbortController()
    inFlight = Promise.resolve().then(() => poll(controller.signal)).finally(() => {
      inFlight = controller = null
      if (running) timer = setTimeout(triggerOnce, intervalMs)
      else release()
    })
    return inFlight
  }

  function stop() {
    running = false
    clearTimeout(timer)
    controller?.abort()
    // Keep the lock until even an adapter that ignores abort has settled.
    if (!inFlight) release()
    return inFlight ?? Promise.resolve()
  }

  return {
    start() {
      if (!enabled || running) return false
      acquire()
      running = true
      triggerOnce()
      return true
    },
    stop,
    disable() {
      enabled = false
      return stop()
    },
    triggerOnce,
  }
}
