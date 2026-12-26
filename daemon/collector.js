// One owner in this companion process, including manually triggered polls.
// Sources are explicit {id, collect({signal})} adapters returning JSON readings.
let owner = null

export function createCollector({
  sources = [], intervalMs = 30_000, enabled = true, onSnapshot, onError,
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

  function acquire() {
    if (owner && owner !== identity) throw new Error('Collector already active')
    owner = identity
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
    try { await onSnapshot?.(snapshot) } catch (error) { await report(error) }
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
      else owner = null
    })
    return inFlight
  }

  function stop() {
    running = false
    clearTimeout(timer)
    controller?.abort()
    // Keep the lock until even an adapter that ignores abort has settled.
    if (!inFlight && owner === identity) owner = null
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
