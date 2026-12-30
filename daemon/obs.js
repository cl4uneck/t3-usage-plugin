import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto'
import {createServer} from 'node:http'
import {querySnapshot} from '../core/projection.js'

// Never use an instance's display name, alias or arbitrary driver string as text.
const drivers = new Set(['codex', 'antigravity', 'opencode', 'claudeAgent', 'claude', 'pi',
  'cursor', 'muse', 'grok', 'fx', 'kiro', 'githubCopilot'])
const rows = (value, environments) => Array.isArray(value) ? value.filter(row => row && !row.hidden &&
  (row.status == null || row.status === 'enabled') && (row.quality == null || row.quality === 'fresh') &&
  (row.environment === undefined || environments?.includes(row.environment))) : []
const percent = value => Number.isFinite(value) && value >= 0 && value <= 100
const contextUsed = row => row?.contextPercent ?? row?.context?.usedPercentage ?? row?.context?.usedPercent

// One row per driver, showing the tightest quota and the next scheduled reset.
// Accept normalized accounts, host usage windows and the v1 display envelope.
export function projectObsSnapshot(snapshot, {metrics = ['quotas', 'resets', 'context'], allowedDrivers = null,
  allowedEnvironments = ['local']} = {}) {
  if (snapshot?.environment != null || snapshot?.meta?.environment != null || snapshot?.accounts) {
    const {sourceState, quotas} = displayMeasurements(snapshot, allowedEnvironments)
    if (sourceState !== 'fresh') return {sourceState, providers:[]}
    snapshot = {quotas}
  } else if (!snapshot || snapshot.error || snapshot.hidden || snapshot.source === 'disconnected' ||
      snapshot.meta?.source === 'disconnected' || snapshot.sourceState === 'revoked') {
    return {sourceState:'offline', providers:[]}
  } else if (snapshot.stale || snapshot.meta?.freshness === 'stale' || snapshot.sourceState === 'stale') {
    return {sourceState:'stale', providers:[]}
  }
  const data = snapshot?.data ?? snapshot ?? {}
  const selected = new Set(metrics)
  const allowed = allowedDrivers === null ? null : new Set(allowedDrivers)
  const aggregates = new Map()
  const visibleRows = value => rows(value, allowedEnvironments)
  const providers = visibleRows(data.providers)
  const accounts = visibleRows(data.accounts)
  // Older host envelopes may carry a parallel quota/reset list. If there is
  // an account reference, its parent must still be visible in this view.
  const belongs = row => (!row.account || !Array.isArray(data.accounts) ||
    accounts.some(a => a.account === row.account && (!a.provider || a.provider === row.provider))) &&
    (!row.provider || !data.providers?.length || providers.some(p => p.provider === row.provider))
  const aliases = new Map(providers.filter(p => p.provider).map(p => [p.provider, p.driver]))
  const driverOf = row => row.driver ?? aliases.get(row.provider) ?? row.provider

  function add(row, driver) {
    if (!driver || (allowed && !allowed.has(driver))) return
    const key = drivers.has(driver) ? driver : 'other'
    const result = aggregates.get(key) ?? {driver:key}
    const used = row.usedPercent ?? row.used
    const left = row.remainingPercent ?? (row.unit === 'percent' ? row.remaining : null) ??
      (percent(used) ? 100 - used : null)
    if (selected.has('quotas') && percent(left))
      result.remainingPercent = Math.min(result.remainingPercent ?? 100, left)
    if (selected.has('resets')) {
      const raw = row.resetsAt ?? row.expectedAt ?? row.reset
      const time = typeof raw === 'string' ? Date.parse(raw) : raw
      if (Number.isFinite(time) && time >= 0 && time <= 8.64e15 &&
          (!result.resetsAt || time < Date.parse(result.resetsAt)))
        result.resetsAt = new Date(time).toISOString()
    }
    const context = contextUsed(row)
    if (selected.has('context') && percent(context))
      result.contextPercent = Math.max(result.contextPercent ?? 0, context)
    if (Object.keys(result).length > 1) aggregates.set(key, result)
  }

  for (const account of [...providers, ...accounts.filter(belongs)]) {
    const driver = driverOf(account)
    add(account, driver)
    for (const win of visibleRows(account.usageLimits?.windows ?? account.windows)) add(win, driver)
    for (const group of visibleRows(account.groups))
      for (const win of visibleRows(group.windows)) add(win, driver)
  }
  for (const quota of visibleRows(data.quotas).filter(belongs)) add(quota, driverOf(quota))
  for (const reset of visibleRows(data.resets).filter(belongs)) add({expectedAt:reset.expectedAt ?? reset.resetsAt}, driverOf(reset))
  const result = {providers:[...aggregates.values()]}
  const context = contextUsed(data)
  const active = data.context?.driver ?? providers.find(p => p.instanceId && p.instanceId === data.providerInstanceId)?.driver
  if (selected.has('context') && percent(context) && (!allowed || allowed.has(active)) &&
      (!data.providerInstanceId || providers.some(p => p.instanceId === data.providerInstanceId)) &&
      (!data.context || visibleRows([data.context]).some(belongs)))
    result.contextPercent = context
  return result
}

// Only measurements belonging to an authorized account can contribute to a
// display. Resets come from the same windows, never from a separate raw list.
export function displayMeasurements(snapshot, allowedEnvironments = ['local']) {
  const offline = {sourceState:'offline', quotas:[]}
  const stale = {sourceState:'stale', quotas:[]}
  const environment = snapshot?.environment ?? snapshot?.meta?.environment
  if (!environment || !Array.isArray(allowedEnvironments) || !allowedEnvironments.includes(environment) ||
      snapshot.error || snapshot.hidden) return offline
  const visible = row => !row.hidden && (row.environment === undefined || row.environment === environment)
  const inventory = snapshot.providers ?? snapshot.data?.providers ?? []
  const providers = new Map(rows(inventory, [environment]).map(p => [p.provider, p.driver]))
  const allowedProvider = p => !inventory.length || providers.has(p)
  let view = snapshot
  if (snapshot.environment != null) {
    const accounts = (snapshot.accounts ?? []).filter(a => visible(a) && a.status === 'enabled' && allowedProvider(a.provider))
    view = querySnapshot({...snapshot, accounts}, {environment},
      {scopes:['display:read'], allowedEnvironments:[environment], allowSnapshot:true})
    if (!view.ok) return offline
  }
  if (view.meta?.source !== 'online') return offline
  if (snapshot.stale || view.meta.freshness && view.meta.freshness !== 'fresh' ||
      view.meta.reasons?.some(reason => ['stale', 'reset_due', 'unverified'].includes(reason))) return stale
  const accounts = rows(view.data?.accounts, [environment]).filter(a => a.status === 'enabled' && a.quality === 'fresh')
  const quotas = rows(view.data?.quotas, [environment]).filter(q => q.quality === 'fresh' &&
    allowedProvider(q.provider) && accounts.some(a => a.provider === q.provider && a.account === q.account))
    .map(q => ({driver:providers.get(q.provider) ?? q.provider, remainingPercent:q.remainingPercent,
      resetsAt:q.resetsAt, checkedAt:q.checkedAt}))
  return quotas.length ? {sourceState:'fresh', quotas} : stale
}

// Both displays receive only the projected fields, and render them as text.
export const displayScript = `
const panel = document.querySelector('main')
function draw(data) {
  panel.replaceChildren()
  if (data.sourceState === 'offline' || data.sourceState === 'stale') panel.textContent = data.sourceState
  function card(name, value) {
    const item = document.createElement('article')
    const heading = document.createElement('strong')
    heading.textContent = name
    item.append(heading, document.createTextNode(value))
    panel.append(item)
  }
  for (const row of data.providers) {
    const values = []
    if (row.remainingPercent != null) values.push(Math.round(row.remainingPercent) + '% left')
    if (row.resetsAt) values.push('Reset ' + new Date(row.resetsAt).toLocaleString())
    if (row.contextPercent != null) values.push('Context ' + Math.round(row.contextPercent) + '%')
    card(row.driver, values.join(' · '))
  }
  if (data.contextPercent != null) card('Context', Math.round(data.contextPercent) + '% used')
}`

function widget(nonce) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Usage</title>
<style nonce="${nonce}">
body {margin:0; background: transparent; color:white; font:600 20px system-ui}
main {display:flex; flex-wrap:wrap; gap:8px}
article {padding:8px 14px; background:#10151ede; border-radius:12px}
strong {display:block; color:#8be3ca; text-transform:capitalize}
</style><form hidden autocomplete="off"><input type="password" aria-label="Display token" required>
<button>Connect</button></form><main></main><script nonce="${nonce}">
${displayScript}
const form = document.querySelector('form')
function connect() {
  const stream = new EventSource('/obs/events')
  stream.onmessage = event => draw(JSON.parse(event.data))
  stream.onerror = () => {
    panel.replaceChildren()
    if (stream.readyState === EventSource.CLOSED) form.hidden = false
  }
}
form.onsubmit = async event => {
  event.preventDefault()
  const token = form.querySelector('input').value.trim()
  form.reset()
  form.hidden = true
  try {
    const response = await fetch('/obs/session', {method:'POST', mode:'same-origin', redirect:'error',
      headers:{'Content-Type':'application/json'}, body:JSON.stringify({token})})
    if (response.ok) return connect()
  } catch {}
  form.hidden = false
}
connect()
</script></html>`
}

const hash = token => createHash('sha256').update(token).digest()

export async function displayCredential(req, cookieName) {
  if (req.headers.authorization !== undefined)
    return req.headersDistinct.authorization.length === 1 && /^Bearer (\S+)$/i.exec(req.headers.authorization)?.[1]
  if (req.method === 'POST') {
    const chunks = []
    let size = 0
    try {
      for await (const chunk of req) {
        if ((size += chunk.length) > 4096) return
        chunks.push(chunk)
      }
      const {token} = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      return typeof token === 'string' && token
    } catch { return }
  }
  const cookies = req.headers.cookie?.split(/;\s*/).filter(value => value.startsWith(cookieName + '='))
  if (cookies?.length === 1) return cookies[0].slice(cookieName.length + 1)
}

// getSnapshot reads the daemon's published state. It must never poll a provider.
export function createObsServer({
  getSnapshot, metrics, allowedDrivers, host = '127.0.0.1', port = 0,
  environment = 'local', allowedEnvironments = [environment], intervalMs = 5000, sessionTtlMs = 12 * 60 * 60_000,
} = {}) {
  if (typeof getSnapshot !== 'function') throw new TypeError('Missing snapshot reader')
  if (!['127.0.0.1', '::1', 'localhost'].includes(host))
    throw new Error('OBS requires a loopback host')
  if (![intervalMs, sessionTtlMs].every(ms => Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647))
    throw new RangeError('Invalid OBS interval or lifetime')
  const sessions = new Map()
  const streams = new Set()
  let origin, timer, pending

  function createSession() {
    const sessionId = randomUUID()
    const token = randomBytes(32).toString('base64url')
    const expiry = setTimeout(() => revokeSession(sessionId), sessionTtlMs).unref()
    const expiresAt = Date.now() + sessionTtlMs
    sessions.set(sessionId, {sessionId, digest:hash(token), expiresAt, expiry, responses:new Set()})
    return {sessionId, token, expiresAt, get url() { return origin ? origin + '/obs' : null }}
  }

  function revokeSession(sessionId) {
    const session = sessions.get(sessionId)
    if (!session) return false
    sessions.delete(sessionId)
    clearTimeout(session.expiry)
    for (const response of session.responses) {
      if (!response.headersSent) response.writeHead(401)
      response.end()
    }
    return true
  }

  async function read() {
    try {
      const snapshot = await getSnapshot(environment)
      return JSON.stringify(projectObsSnapshot(snapshot, {metrics, allowedDrivers, allowedEnvironments}))
    } catch { return JSON.stringify({sourceState:'offline', providers:[]}) }
  }

  // Share one read across concurrent subscribers. Slow clients skip frames.
  function publish() {
    if (!streams.size || pending) return pending
    pending = read().then(json => {
      for (const response of streams) {
        if (!response.writableEnded && !response.writableNeedDrain) response.write('data: ' + json + '\n\n')
      }
    }).catch(() => {
      for (const response of streams) response.end()
    }).finally(() => { pending = null })
    return pending
  }

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    const reject = status => res.writeHead(status).end()
    const {headers, headersDistinct} = req
    if (headersDistinct.host?.length !== 1 || 'http://' + headers.host !== origin ||
        (headers.origin !== undefined && headers.origin !== origin)) return reject(403)
    const path = req.url.split('?')[0]
    if (!['/obs', '/obs/snapshot', '/obs/events', '/obs/session'].includes(path)) return reject(404)
    if (req.method !== (path === '/obs/session' ? 'POST' : 'GET')) return reject(405)
    if (req.url.includes('?')) return reject(401)
    if (path === '/obs') {
      const nonce = randomBytes(18).toString('base64')
      res.setHeader('Content-Security-Policy', "default-src 'none'; connect-src 'self'; frame-ancestors 'none'; " +
        "form-action 'none'; base-uri 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'")
      return res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}).end(widget(nonce))
    }
    const token = await displayCredential(req, 't3_um_obs_session')
    if (!token) return reject(401)
    const digest = hash(token)
    const cookieAuth = req.method === 'GET' && !headers.authorization
    const session = [...sessions.values()].find(item => {
      const expected = cookieAuth ? item.cookieDigest : item.digest
      return expected && timingSafeEqual(expected, digest)
    })
    if (!session || Date.now() >= session.expiresAt) return reject(401)
    if (path === '/obs/session') {
      const cookie = randomBytes(32).toString('base64url')
      session.cookieDigest = hash(cookie)
      res.setHeader('Set-Cookie', 't3_um_obs_session=' + cookie + '; HttpOnly; SameSite=Strict; Path=/obs')
      return res.writeHead(204).end()
    }
    session.responses.add(res)
    res.once('close', () => session.responses.delete(res))
    if (path === '/obs/snapshot') {
      let json
      try { json = await read() } catch { if (!res.writableEnded) reject(503); return }
      if (res.writableEnded) return
      return res.writeHead(200, {'Content-Type':'application/json'}).end(json)
    }
    res.writeHead(200, {'Content-Type':'text/event-stream', 'Connection':'keep-alive'})
    res.flushHeaders()
    streams.add(res)
    res.once('close', () => {
      streams.delete(res)
      if (!streams.size) {
        clearInterval(timer)
        timer = null
      }
    })
    timer ??= setInterval(publish, intervalMs).unref()
    publish()
  })
  server.maxConnections = 32

  return {
    createSession, revokeSession, publish,
    listSessions:() => [...sessions.values()].map(({sessionId, expiresAt}) => ({sessionId, expiresAt})),
    address: () => server.address(),
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen({host:host === 'localhost' ? '127.0.0.1' : host, port}, () => {
          server.off('error', reject)
          resolve()
        })
      })
      const address = server.address()
      origin = 'http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + address.port
      return {...address, url:origin}
    },
    async close() {
      for (const id of sessions.keys()) revokeSession(id)
      clearInterval(timer)
      timer = null
      if (server.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
      origin = null
    },
  }
}
