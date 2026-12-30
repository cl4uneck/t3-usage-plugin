import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto'
import {createServer} from 'node:http'
import {createRequire} from 'node:module'
import {mkdirSync} from 'node:fs'
import {dirname} from 'node:path'
import {displayCredential, displayMeasurements, displayScript, projectObsSnapshot} from './obs.js'

// SQLite's rollback journal and exclusive writer lock serialize the complete
// read/modify/write across processes and recover after a writer crashes.
// Both machines must use the same file on a filesystem supporting file locks.
export function createFileLeaseStore(filePath, {now = Date.now} = {}) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath === ':memory:')
    throw new TypeError('Expected a lease file path')
  const {DatabaseSync} = createRequire(import.meta.url)('node:sqlite')
  mkdirSync(dirname(filePath), {recursive:true, mode:0o700})
  const instance = randomUUID()
  function change(action, owner, ttlMs) {
    if (action !== 'current' && (typeof owner !== 'string' || !owner.trim())) throw new TypeError('Missing lease owner')
    if (['acquire', 'renew'].includes(action) && (!Number.isSafeInteger(ttlMs) || ttlMs < 1))
      throw new RangeError('Invalid lease duration')
    const db = new DatabaseSync(filePath)
    try {
      db.exec('PRAGMA busy_timeout=2000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS lease(owner TEXT, instance TEXT, expiresAt INTEGER)')
      const time = now()
      const row = db.prepare('SELECT * FROM lease WHERE expiresAt > ?').get(time)
      const mine = row?.owner === owner && row?.instance === instance
      if (action === 'current') return row ? {owner:row.owner, expiresAt:row.expiresAt} : null
      if (!mine && (row || action !== 'acquire')) return false
      db.exec('DELETE FROM lease')
      if (action !== 'release') db.prepare('INSERT INTO lease VALUES (?, ?, ?)').run(owner, instance, time + ttlMs)
      db.exec('COMMIT')
      return true
    } finally { db.close() }
  }
  const acquire = (owner, ttlMs) => change('acquire', owner, ttlMs)
  return {acquire, tryAcquire:acquire, renew:(owner, ttlMs) => change('renew', owner, ttlMs),
    release:owner => change('release', owner), current:() => change('current')}
}

function timestamp(value) {
  return typeof value === 'string' ? Date.parse(value) : Number.isFinite(value) ? value : NaN
}

function measuredAt(reading) {
  if (reading.checkedAt != null) return timestamp(reading.checkedAt)
  const quotas = reading.data?.quotas ?? reading.quotas
  if (Array.isArray(quotas) && quotas.length)
    return Math.min(...quotas.map(row => timestamp(row.checkedAt)))
  const limits = reading.providers?.filter(row => row.usageLimits)
  if (limits?.length) return Math.min(...limits.map(row => timestamp(row.usageLimits.checkedAt)))
  return NaN
}

function unavailable(reading) {
  const quotas = reading.data?.quotas ?? reading.quotas
  return reading.error || reading.stale || reading.source === 'disconnected' ||
    (reading.meta?.source != null && reading.meta.source !== 'online') ||
    (reading.meta?.freshness != null && reading.meta.freshness !== 'fresh') ||
    (Array.isArray(quotas) && quotas.some(row => row.quality != null && row.quality !== 'fresh'))
}

// Only an explicit fresh measurement can light the LIVE indicator. Publication
// times and reset countdowns are deliberately not measurement timestamps.
export function createKioskPayload(snapshot, {now = Date.now()} = {}) {
  if (snapshot?.sourceState === 'revoked') return {sourceState:'revoked', ageMs:null, providers:[]}
  const checked = measuredAt(snapshot ?? {})
  const ageMs = checked <= now ? now - checked :
    Number.isFinite(snapshot?.ageMs) && snapshot.ageMs >= 0 ? snapshot.ageMs : null
  const expires = timestamp(snapshot?.validUntil)
  const fresh = snapshot?.sourceState === 'fresh' && ageMs !== null && !unavailable(snapshot) &&
    (snapshot.validUntil == null || expires > now)
  return {...projectObsSnapshot(snapshot), sourceState:fresh ? 'fresh' : 'cached-offline', ageMs}
}

export const createPiKioskPayload = createKioskPayload

// The owner supplies an approved adapter and a shared, atomic acquire-or-renew
// operation. Adapters must honor AbortSignal, return a measured checkedAt with
// their readings and clear any private secrets in revoke().
export function createPiCollector({nodeId, source, leaseStore, intervalMs = 60_000, now = Date.now} = {}) {
  if (typeof nodeId !== 'string' || !nodeId.trim() || source?.approved !== true || typeof source.fetch !== 'function')
    throw new TypeError('A node ID and explicitly approved source are required')
  if (typeof leaseStore?.tryAcquire !== 'function' || typeof leaseStore.release !== 'function')
    throw new TypeError('A shared lease store is required')
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 1_073_741_823)
    throw new RangeError('Invalid Pi polling interval')
  const ttlMs = intervalMs * 2
  let running = false, revoked = false, owned = false, live = false
  let timer, controller, inFlight, cached

  function getSnapshot() {
    const time = now()
    const fresh = live && cached && time < cached.validUntil
    return createKioskPayload({...cached, sourceState:revoked ? 'revoked' : fresh ? 'fresh' : 'cached-offline'}, {now:time})
  }

  async function release() {
    if (!owned) return
    owned = false
    await leaseStore.release(nodeId)
  }

  async function collect(signal) {
    try {
      const deadline = now() + ttlMs
      owned = await leaseStore.tryAcquire(nodeId, ttlMs) === true
      if (!owned || signal.aborted || now() >= deadline) {
        live = false
        return
      }
      const reading = await source.fetch({signal})
      if (signal.aborted) return
      if (reading?.sourceState === 'revoked') return await revoke()
      const time = now()
      const checkedAt = measuredAt(reading ?? {})
      const validUntil = Math.min(deadline, checkedAt + ttlMs,
        reading?.validUntil == null ? Infinity : timestamp(reading.validUntil))
      const projected = projectObsSnapshot(reading)
      if (!reading || unavailable(reading) ||
          (reading.sourceState != null && reading.sourceState !== 'fresh') ||
          (!projected.providers.length && projected.contextPercent == null) ||
          !(checkedAt <= time && time < validUntil) || (cached && checkedAt <= cached.checkedAt)) {
        live = false
        return
      }
      cached = {...projected, checkedAt, validUntil}
      live = true
    } catch {
      // Never retain or forward adapter errors, which can include credentials.
      live = false
    } finally {
      if (signal.aborted) await release()
    }
  }

  function poll() {
    if (revoked) return Promise.resolve(getSnapshot())
    if (inFlight) return inFlight
    controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(ttlMs)])
    inFlight = collect(signal).then(getSnapshot).finally(() => {
      controller = inFlight = null
    })
    return inFlight
  }

  function start() {
    if (running || revoked) return false
    running = true
    const tick = () => poll().catch(() => { live = false })
    timer = setInterval(tick, intervalMs)
    tick()
    return true
  }

  async function stop() {
    running = live = false
    clearInterval(timer)
    controller?.abort()
    await release()
  }

  async function revoke() {
    if (revoked) return
    revoked = true
    cached = null
    const adapter = source
    source = null
    const stopped = stop()
    const credentials = adapter.credentials
    let cleanup
    try {
      cleanup = adapter.revoke?.()
    } finally {
      if (credentials instanceof Uint8Array) credentials.fill(0)
      if (Object.hasOwn(adapter, 'credentials')) adapter.credentials = null
      await Promise.all([stopped, cleanup])
    }
  }

  return {start, stop, poll, getSnapshot, revoke}
}

// The same-origin endpoint serves createKioskPayload() under the display's
// existing session. Provider access belongs exclusively to the collector.
export function renderPiKioskHtml({orientation = 'landscape', title = 'T3 Usage Monitor', apiBase = ''} = {}) {
  if (!['landscape', 'portrait'].includes(orientation)) throw new RangeError('Invalid kiosk orientation')
  if (typeof apiBase !== 'string' || !/^(?:\/[a-zA-Z0-9_-]+)*\/?$/.test(apiBase))
    throw new TypeError('Expected a same-origin API path')
  const name = String(title).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const [width, height] = orientation === 'portrait' ? [480, 800] : [800, 480]
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${name}</title><style>
* {box-sizing:border-box}
body {margin:0; background:#0e141e; color:#ecf3ff; font:500 clamp(16px,3.5vmin,24px) system-ui}
section {width:min(100%, ${width}px); min-height:min(100dvh, ${height}px); margin:auto; padding:4vmin}
header {display:flex; flex-wrap:wrap; justify-content:space-between; gap:10px; margin-bottom:4vmin}
output {color:#ffca80; font-weight:700}
output[data-state="fresh"] {color:#79e3be}
output[data-state="revoked"] {color:#ff989d}
main {display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:3vmin}
article {padding:4vmin; background:#1c2839; border-radius:14px}
strong {display:block; font-size:1.3em; text-transform:capitalize; margin-bottom:.5em}
@media (orientation:portrait), (max-width:600px) {main {grid-template-columns:1fr}}
</style><section class="${orientation}"><header>${name}<output aria-live="polite">CACHED (offline · —)</output></header>
<form hidden autocomplete="off"><input type="password" aria-label="Display token" required>
<button>Connect</button></form><main></main></section><script>
${displayScript}
const banner = document.querySelector('output')
const form = document.querySelector('form')
form.onsubmit = async event => {
  event.preventDefault()
  const token = form.querySelector('input').value.trim()
  form.reset()
  form.hidden = true
  try {
    const response = await fetch('${apiBase.replace(/\/$/, '')}/session', {method:'POST', mode:'same-origin',
      redirect:'error', headers:{'Content-Type':'application/json'}, body:JSON.stringify({token})})
    if (response.ok) {
      revoked = false
      return refresh()
    }
  } catch {}
  form.hidden = false
}
let lastAge = null, receivedAt, revoked = false
function show(state) {
  banner.dataset.state = state
  const age = lastAge == null ? '—' : Math.floor((lastAge + Date.now() - receivedAt) / 1000) + 's'
  banner.textContent = state === 'fresh' ? 'LIVE' : state === 'revoked' ? 'REVOKED' : 'CACHED (offline · ' + age + ')'
}
async function refresh() {
  try {
    const response = await fetch('${apiBase.replace(/\/$/, '')}/snapshot', {
      cache:'no-store', mode:'same-origin', redirect:'error', signal:AbortSignal.timeout(5000)
    })
    if ([401, 403].includes(response.status)) revoked = true
    if (!response.ok && !revoked) throw Error()
    const data = revoked ? null : await response.json()
    if (revoked || data.sourceState === 'revoked') {
      revoked = true
      panel.replaceChildren()
      form.hidden = false
      return show('revoked')
    }
    draw(data)
    receivedAt = Date.now()
    lastAge = data.ageMs
    show(data.sourceState === 'fresh' ? 'fresh' : 'cached-offline')
  } catch {
    show('cached-offline')
  }
  setTimeout(refresh, 5000)
}
refresh()
</script></html>`
}

export function createPiKioskServer({getSnapshot, host = '127.0.0.1', port = 0, orientation = 'landscape',
  token, allowedEnvironments = ['local'], now = Date.now} = {}) {
  if (!['127.0.0.1', '::1'].includes(host)) throw new Error('Kiosk requires loopback')
  if (typeof getSnapshot !== 'function' || typeof token !== 'string' || !token.trim() ||
      !Array.isArray(allowedEnvironments) || !allowedEnvironments.length)
    throw new Error('Expected a snapshot reader, display token and environment')
  const html = renderPiKioskHtml({orientation})
  const digest = value => createHash('sha256').update(value).digest()
  const bearer = digest(token)
  const cookie = randomBytes(32).toString('base64url')
  const session = digest(cookie)
  let origin, revoked = false, published, hasPublished = false
  function revokeAll() {
    revoked = true
    published = null
  }
  function publish(snapshot) {
    if (revoked) return false
    hasPublished = arguments.length > 0
    published = hasPublished ? structuredClone(snapshot) : null
    return true
  }
  const server = createServer(async (req, res) => {
    const reject = status => res.writeHead(status).end()
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    if (req.headersDistinct.host?.length !== 1 || 'http://' + req.headers.host !== origin ||
        (req.headers.origin !== undefined && req.headers.origin !== origin)) return reject(403)
    if (req.url.includes('?')) return reject(401)
    if (req.url === '/' && req.method === 'GET') {
      res.setHeader('Content-Security-Policy', "default-src 'none'; connect-src 'self'; frame-ancestors 'none'; " +
        "base-uri 'none'; form-action 'none'; script-src 'sha256-" +
        digest(html.match(/<script>([\s\S]+)<\/script>/)[1]).toString('base64') + "'; style-src 'unsafe-inline'")
      return res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}).end(html)
    }
    const login = req.url === '/session' && req.method === 'POST'
    if (!login && (req.url !== '/snapshot' || req.method !== 'GET')) return reject(404)
    const value = await displayCredential(req, 't3_um_pi_session')
    if (revoked || !value || !timingSafeEqual(digest(value), login || req.headers.authorization ? bearer : session))
      return reject(401)
    if (login) {
      res.setHeader('Set-Cookie', 't3_um_pi_session=' + cookie + '; HttpOnly; SameSite=Strict; Path=/snapshot')
      return res.writeHead(204).end()
    }
    let payload
    try {
      const state = hasPublished ? published : await getSnapshot(allowedEnvironments[0])
      const reading = displayMeasurements(state, allowedEnvironments)
      payload = createPiKioskPayload(reading, {now:state?.now ?? now()})
    } catch { payload = createPiKioskPayload(null) }
    if (revoked) return reject(401)
    const {sourceState, ageMs, providers} = payload
    res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({sourceState, ageMs, providers}))
  })
  server.maxConnections = 32
  return {
    address:() => server.address(), publish, revokeAll,
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen({host, port}, () => { server.off('error', reject); resolve() })
      })
      const address = server.address()
      origin = 'http://' + (host === '::1' ? '[::1]' : host) + ':' + address.port
      return {...address, url:origin}
    },
    async close() {
      revokeAll()
      if (server.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
    },
  }
}
