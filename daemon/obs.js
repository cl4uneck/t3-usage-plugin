import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto'
import {createServer} from 'node:http'
import {URL} from 'node:url'

// Never use an instance's display name, alias or arbitrary driver string as text.
const drivers = new Set(['codex', 'antigravity', 'opencode', 'claudeAgent', 'claude', 'pi',
  'cursor', 'muse', 'grok', 'fx', 'kiro', 'githubCopilot'])
const rows = value => Array.isArray(value) ? value.filter(row => row && !row.hidden) : []
const percent = value => Number.isFinite(value) && value >= 0 && value <= 100
const contextUsed = row => row?.contextPercent ?? row?.context?.usedPercentage ?? row?.context?.usedPercent

// One row per driver, showing the tightest quota and the next scheduled reset.
// Accept normalized accounts, host usage windows and the v1 display envelope.
export function projectObsSnapshot(snapshot, {metrics = ['quotas', 'resets', 'context'], allowedDrivers = null} = {}) {
  const data = snapshot?.data ?? snapshot ?? {}
  const selected = new Set(metrics)
  const allowed = allowedDrivers === null ? null : new Set(allowedDrivers)
  const aggregates = new Map()
  const providers = rows(data.providers)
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

  for (const account of [...providers, ...rows(data.accounts)]) {
    const driver = driverOf(account)
    add(account, driver)
    for (const win of rows(account.usageLimits?.windows ?? account.windows)) add(win, driver)
    for (const group of rows(account.groups))
      for (const win of rows(group.windows)) add(win, driver)
  }
  for (const quota of rows(data.quotas)) add(quota, driverOf(quota))
  for (const reset of rows(data.resets)) add({expectedAt:reset.expectedAt ?? reset.resetsAt}, driverOf(reset))
  const result = {providers:[...aggregates.values()]}
  const context = contextUsed(data)
  const active = data.context?.driver ?? providers.find(p => p.instanceId && p.instanceId === data.providerInstanceId)?.driver
  if (selected.has('context') && percent(context) && (!allowed || allowed.has(active)))
    result.contextPercent = context
  return result
}

// Both displays receive only the projected fields, and render them as text.
export const displayScript = `
const panel = document.querySelector('main')
function draw(data) {
  panel.replaceChildren()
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
</style><main></main><script nonce="${nonce}">
${displayScript}
const token = new URLSearchParams(location.search).get('token')
const stream = new EventSource('/obs/events?token=' + encodeURIComponent(token))
stream.onmessage = event => draw(JSON.parse(event.data))
stream.onerror = () => panel.replaceChildren()
</script></html>`
}

const hash = token => createHash('sha256').update(token).digest()

// getSnapshot reads the daemon's published state. It must never poll a provider.
export function createObsServer({
  getSnapshot, metrics, allowedDrivers, host = '127.0.0.1', port = 0,
  allowNonLoopback = false, intervalMs = 5000, sessionTtlMs = 12 * 60 * 60_000,
} = {}) {
  if (typeof getSnapshot !== 'function') throw new TypeError('Missing snapshot reader')
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) && allowNonLoopback !== true)
    throw new Error('OBS requires a loopback host')
  if (![intervalMs, sessionTtlMs].every(ms => Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647))
    throw new RangeError('Invalid OBS interval or lifetime')
  const sessions = new Map()
  const streams = new Set()
  let origin, timer, pending

  function createSession({label} = {}) {
    const sessionId = randomUUID()
    const token = randomBytes(32).toString('base64url')
    const expiry = setTimeout(() => revokeSession(sessionId), sessionTtlMs).unref()
    sessions.set(sessionId, {digest:hash(token), expiry, responses:new Set()})
    return {sessionId, label, token}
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
    const snapshot = await getSnapshot()
    return JSON.stringify(projectObsSnapshot(snapshot, {metrics, allowedDrivers}))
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
    if (req.method !== 'GET') return reject(405)
    const path = req.url.split('?')[0]
    if (!['/obs', '/obs/snapshot', '/obs/events'].includes(path)) return reject(404)
    const tokens = new URL(req.url, origin).searchParams.getAll('token')
    if (headers.authorization !== undefined) {
      if (path === '/obs' || headersDistinct.authorization.length !== 1) return reject(401)
      tokens.push(/^Bearer ([\w-]+)$/i.exec(headers.authorization)?.[1])
    }
    if (tokens.length !== 1 || !tokens[0]) return reject(401)
    const digest = hash(tokens[0])
    const session = [...sessions.values()].find(item => timingSafeEqual(item.digest, digest))
    if (!session) return reject(401)
    if (path === '/obs') {
      const nonce = randomBytes(18).toString('base64')
      res.setHeader('Content-Security-Policy', "default-src 'none'; connect-src 'self'; frame-ancestors 'none'; " +
        "base-uri 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'")
      return res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}).end(widget(nonce))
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
      if (server.listening) await new Promise(resolve => server.close(resolve))
    },
  }
}
