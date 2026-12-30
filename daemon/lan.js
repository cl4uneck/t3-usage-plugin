import {createServer as httpServer} from 'node:http'
import {createServer as httpsServer} from 'node:https'
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto'
import {URL} from 'node:url'
import {readFileSync} from 'node:fs'

const secret = () => randomBytes(32).toString('base64url')
const hash = value => createHash('sha256').update(value).digest()
const label = value => typeof value === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,39}$/u.test(value)
const timestamp = value => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : null

export function createPairingSession({ttlMs = 120_000, maxAttempts = 5, now = Date.now} = {}) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(maxAttempts) || maxAttempts <= 0)
    throw new RangeError('Invalid pairing limits')
  const code = randomBytes(4).toString('hex').toUpperCase()
  const expiresAt = now() + ttlMs
  let attempts = 0
  let consumed = false
  return {
    code, expiresAt,
    get attempts() { return attempts },
    get locked() { return attempts >= maxAttempts },
    verify(candidate) {
      if (consumed || attempts >= maxAttempts || now() >= expiresAt) return false
      const value = typeof candidate === 'string' ? candidate.toUpperCase() : ''
      if (!timingSafeEqual(hash(code), hash(value))) {
        attempts++
        return false
      }
      consumed = true
      return true
    },
  }
}

// Input is the publisher's v1 SnapshotResponse. Each host grant names one
// environment/provider/account/group and supplies its own phone display label.
// Never fall back to a provider label or even an opaque internal identifier.
export function projectLanSnapshot(snapshot, {aliases = []} = {}) {
  const meta = snapshot?.meta
  const quotas = snapshot?.data?.quotas
  const rows = []
  for (const item of Array.isArray(quotas) ? quotas : []) {
    if (!item || item.hidden || !Array.isArray(aliases) ||
        (item.environment !== undefined && item.environment !== meta?.environment)) continue
    const accounts = snapshot.data.accounts
    if (accounts !== undefined) {
      const account = Array.isArray(accounts) && accounts.find(row => row?.provider === item.provider && row.account === item.account)
      if (!account || account.hidden || account.status && account.status !== 'enabled' ||
          account.environment !== undefined && account.environment !== meta?.environment) continue
    }
    const grant = aliases.find(entry => label(entry?.alias) && typeof meta?.environment === 'string' &&
      entry.environment === meta.environment && ['provider', 'account', 'group'].every(key =>
        typeof item[key] === 'string' && item[key].length && item[key] === entry[key]))
    if (!grant) continue
    const {period, quality, remainingPercent, checkedAt, resetsAt} = item
    rows.push({
      alias: grant.alias,
      period: ['session', 'weekly', 'monthly'].includes(period) ? period : 'other',
      quality: ['fresh', 'stale', 'expired', 'unverified'].includes(quality) ? quality : 'unavailable',
      remainingPercent: Number.isFinite(remainingPercent) && remainingPercent >= 0 && remainingPercent <= 100
        ? remainingPercent : null,
      checkedAt: timestamp(checkedAt), resetsAt: timestamp(resetsAt),
    })
  }
  return {source: meta?.source === 'online' ? 'online' : 'disconnected', generatedAt: timestamp(meta?.generatedAt), rows}
}

const script = `
const form = document.querySelector('form')
const message = document.querySelector('p')
const list = document.querySelector('ul')
function display() {
  const stream = new EventSource('/lan/events')
  stream.onmessage = event => {
    const {source, rows, ageMs} = JSON.parse(event.data)
    form.hidden = true
    message.textContent = source === 'online' ? 'Remaining usage' : 'Source offline · last known usage' +
      (ageMs == null ? '' : ' · ' + Math.floor(ageMs / 1000) + 's ago')
    list.replaceChildren(...rows.map(row => {
      const li = document.createElement('li')
      const value = row.remainingPercent === null ? 'Unknown' : Math.round(row.remainingPercent) + '%'
      li.textContent = row.alias + ' · ' + row.period + ' · ' + value + ' · ' + row.quality
      return li
    }))
  }
  stream.onerror = () => {
    list.replaceChildren()
    if (stream.readyState === EventSource.CLOSED) {
      form.hidden = false
      message.textContent = 'Enter a new code from your computer.'
    } else message.textContent = 'Reconnecting…'
  }
}
form.onsubmit = async event => {
  event.preventDefault()
  form.hidden = true
  try {
    const response = await fetch('/lan/pair/request', {method:'POST',
      headers:{'Content-Type':'application/json', 'X-Lan-Client':'browser'},
      body:JSON.stringify(Object.fromEntries(new FormData(form)))})
    form.reset()
    if (!response.ok) throw new Error()
    const {requestId} = await response.json()
    message.textContent = 'Approve this phone on your computer.'
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, 1500))
      const poll = await fetch('/lan/pair/status?requestId=' + requestId)
      const {status} = await poll.json()
      if (status === 'approved') return display()
      if (status !== 'pending') throw new Error()
    }
  } catch {
    message.textContent = 'Pairing failed. Check the code or request a new one.'
    form.hidden = false
  }
}
display()
`
const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Usage Monitor</title>
<style>body{color-scheme:light dark;background:Canvas;color:CanvasText;font:1.1rem system-ui;
max-width:26rem;margin:8vh auto;padding:1rem}input,button{display:block;font:inherit;padding:.7rem;
margin:.4rem 0 1rem;width:100%;box-sizing:border-box}li{margin-bottom:1rem}</style>
<h1>Usage Monitor</h1><p>Connecting…</p><ul></ul><form hidden method="post">
<label>Device name<input name="deviceName" maxlength="40" required value="Phone"></label>
<label>Pairing code<input name="code" autocomplete="one-time-code" autocapitalize="characters"
maxlength="8" required></label><button>Pair phone</button></form><script>${script}</script></html>`

function json(res, status, body) {
  res.writeHead(status, {'Content-Type': 'application/json'})
  res.end(JSON.stringify(body))
}

async function readRequest(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return null
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > 2048) return null
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

const cookie = (req, name) => req.headers.cookie?.split(/;\s*/).find(part => part.startsWith(name + '='))?.slice(name.length + 1)
const secureCookie = (name, value) => name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Strict'

// The host starts this listener explicitly and pushes each new snapshot once.
// publicOrigin is the phone-facing HTTPS origin when a tunnel terminates TLS.
export function createLanServer({
  host = '127.0.0.1', port = 0, tls, tlsCertPath, tlsKeyPath, trustedTunnel = false, publicOrigin,
  now = Date.now, sessionTtlMs = 86_400_000, staleAfterMs = 120_000, heartbeatMs = 20_000,
} = {}) {
  const requests = new Map()
  const devices = new Map()
  let server, starting, origin, authority, heartbeat, pairing, snapshot, publishedAt

  function revokeDevice(deviceId) {
    const device = devices.get(deviceId)
    if (!device) return false
    devices.delete(deviceId)
    clearTimeout(device.timer)
    for (const res of device.streams) res.end()
    device.streams.clear()
    for (const [id, request] of requests) {
      if (request.deviceId === deviceId) forget(id)
    }
    return true
  }

  function forget(id) {
    const request = requests.get(id)
    if (!request) return
    requests.delete(id)
    clearTimeout(request.timer)
    // An unclaimed approval must not leave a live device behind.
    if (request.token) revokeDevice(request.deviceId)
  }

  function revokeAllDevices() {
    pairing = null
    snapshot = null
    for (const id of requests.keys()) forget(id)
    for (const id of devices.keys()) revokeDevice(id)
  }

  function lookup(id) {
    const request = requests.get(id)
    if (request && now() >= request.expiresAt) forget(id)
    return requests.get(id)
  }

  async function requestPairing(req, res) {
    const session = pairing
    const body = await readRequest(req)
    if (!label(body?.deviceName) || typeof body?.code !== 'string') return json(res, 400, {error:'invalid_request'})
    if (!session || session !== pairing || !session.verify(body.code))
      return json(res, session?.locked ? 429 : 403, {error:'pairing_failed'})
    pairing = null
    const requestId = secret()
    const request = {status:'pending', deviceName:body.deviceName, expiresAt:session.expiresAt}
    if (req.headers['x-lan-client'] === 'browser') {
      const proof = secret()
      request.proofHash = hash(proof)
      res.setHeader('Set-Cookie', secureCookie('__Host-lan-pair', proof) + '; Max-Age=120')
    }
    request.timer = setTimeout(() => forget(requestId), session.expiresAt - now()).unref()
    requests.set(requestId, request)
    json(res, 202, {status:'pending', requestId})
  }

  function approvePairing(requestId, {aliasScope = []} = {}) {
    const request = lookup(requestId)
    if (request?.status !== 'pending' || !Array.isArray(aliasScope)) return null
    const deviceId = secret()
    const token = secret()
    const device = {deviceId, deviceName:request.deviceName, aliasScope:structuredClone(aliasScope), tokenHash:hash(token),
      expiresAt:now() + sessionTtlMs, streams:new Set()}
    device.timer = setTimeout(() => revokeDevice(deviceId), sessionTtlMs).unref()
    devices.set(deviceId, device)
    Object.assign(request, {status:'approved', deviceId, token})
    return {deviceId}
  }

  function status(req, res, id) {
    const request = lookup(id)
    if (!request || (request.proofHash && !timingSafeEqual(request.proofHash, hash(cookie(req, '__Host-lan-pair') ?? ''))))
      return json(res, 200, {status:'expired'})
    const result = {status:request.status}
    if (request.token) {
      if (now() >= devices.get(request.deviceId).expiresAt) {
        forget(id)
        return json(res, 200, {status:'expired'})
      }
      result.deviceId = request.deviceId
      if (request.proofHash) res.setHeader('Set-Cookie', secureCookie('__Host-monitor', request.token))
      else result.token = request.token
      delete request.token
    }
    json(res, 200, result)
  }

  function authenticate(req) {
    const token = req.headers.authorization === undefined ? cookie(req, '__Host-monitor') :
      /^Bearer ([\w-]{43})$/i.exec(req.headers.authorization)?.[1]
    if (!token) return
    const digest = hash(token)
    for (const device of devices.values()) {
      if (now() >= device.expiresAt) revokeDevice(device.deviceId)
      else if (timingSafeEqual(digest, device.tokenHash)) return device
    }
  }

  function project(device) {
    const result = projectLanSnapshot(snapshot, {aliases:device.aliasScope})
    const time = now()
    const generated = Date.parse(result.generatedAt)
    const ageMs = snapshot ? Math.max(0, time - publishedAt, Number.isFinite(generated) ? time - generated : 0) : null
    if (ageMs >= staleAfterMs) result.source = 'disconnected'
    for (const row of result.rows) {
      if (row.quality !== 'fresh') continue
      if (result.source !== 'online' || time - Date.parse(row.checkedAt) >= staleAfterMs) row.quality = 'stale'
      else if (Date.parse(row.resetsAt) <= time) row.quality = 'expired'
    }
    return {...result, ageMs}
  }
  const frame = device => 'data: ' + JSON.stringify(project(device)) + '\n\n'
  function broadcast() {
    for (const device of devices.values()) {
      if (now() >= device.expiresAt) {
        revokeDevice(device.deviceId)
        continue
      }
      if (!device.streams.size) continue
      const data = frame(device)
      for (const res of device.streams) {
        if (res.writableNeedDrain) res.destroy()
        else res.write(data)
      }
    }
  }

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    if (req.headersDistinct.host?.length !== 1 || ![authority, origin.host].includes(req.headers.host) ||
        (req.headers.origin !== undefined && req.headers.origin !== origin.origin) ||
        req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, {error:'forbidden'})
    const url = new URL(req.url, origin)
    if (url.searchParams.has('token') || url.searchParams.has('code')) return json(res, 401, {error:'unauthorized'})
    const route = req.method + ' ' + url.pathname
    if (route === 'GET /lan/pair') {
      res.writeHead(200, {'Content-Type':'text/html; charset=utf-8',
        'Content-Security-Policy':"default-src 'none'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; " +
          "style-src 'unsafe-inline'; script-src 'sha256-" + hash(script).toString('base64') + "'"})
      return res.end(page)
    }
    if (route === 'POST /lan/pair/request') return requestPairing(req, res)
    if (route === 'GET /lan/pair/status') return status(req, res, url.searchParams.get('requestId'))
    if (route !== 'GET /lan/snapshot' && route !== 'GET /lan/events') return json(res, 404, {error:'not_found'})
    const device = authenticate(req)
    if (!device) return json(res, 401, {error:'unauthorized'})
    if (route === 'GET /lan/snapshot') return json(res, 200, project(device))
    res.writeHead(200, {'Content-Type':'text/event-stream', 'X-Accel-Buffering':'no'})
    device.streams.add(res)
    res.once('close', () => device.streams.delete(res))
    res.write(frame(device))
  }

  return {
    get enabled() { return server?.listening === true },
    async start() {
      if (server) throw new Error('LAN already started')
      if (tlsCertPath != null || tlsKeyPath != null) {
        if (!tlsCertPath || !tlsKeyPath || tls) throw new Error('TLS requires one key and certificate pair')
      }
      const credentials = tlsCertPath ? {cert:readFileSync(tlsCertPath), key:readFileSync(tlsKeyPath)} : tls
      if (!credentials && (trustedTunnel !== true || !['127.0.0.1', '::1'].includes(host)))
        throw new Error('LAN requires TLS or a trusted tunnel on loopback')
      if (tls && (!tls.key || !tls.cert)) throw new Error('TLS requires a key and certificate')
      if (![sessionTtlMs, staleAfterMs, heartbeatMs].every(ms => Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647))
        throw new RangeError('Invalid LAN interval or lifetime')
      if (publicOrigin !== undefined) {
        if (typeof publicOrigin !== 'string' || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(publicOrigin) ||
            !URL.canParse(publicOrigin))
          throw new Error('Expected a plain HTTPS origin')
        origin = new URL(publicOrigin)
        if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/')
          throw new Error('Expected a plain HTTPS origin')
      }
      const listener = (req, res) => handle(req, res).catch(() => {
        if (!res.headersSent) json(res, 400, {error:'bad_request'})
        else res.destroy()
      })
      server = credentials ? httpsServer({key:credentials.key, cert:credentials.cert}, listener) : httpServer(listener)
      try {
        starting = new Promise((resolve, reject) => {
          server.once('error', reject)
          server.listen({host, port}, () => {
            server.off('error', reject)
            resolve()
          })
        })
        await starting
        const address = server.address()
        authority = (host.includes(':') ? '[' + host + ']' : host) + ':' + address.port
        origin ??= new URL('https://' + authority)
        heartbeat = setInterval(broadcast, Math.min(heartbeatMs, staleAfterMs)).unref()
        return (credentials ? 'https://' : 'http://') + authority
      } catch (error) {
        server.close()
        server = null
        throw error
      } finally {
        starting = null
      }
    },
    getPairingQrPayload() { return server?.listening ? origin.origin + '/lan/pair' : null },
    getPairingInfo() {
      const pairingUrl = server?.listening ? origin.origin + '/lan/pair' : null
      const expiresAt = pairing && !pairing.locked && now() < pairing.expiresAt ? pairing.expiresAt : null
      return {pairingUrl, qrText:pairingUrl, expiresAt}
    },
    beginPairing() {
      if (!server?.listening) throw new Error('LAN is disabled')
      pairing = createPairingSession({now})
      return {code:pairing.code, expiresAt:pairing.expiresAt}
    },
    get pendingApproval() { return this.listPending() },
    listPending() {
      const pending = []
      for (const id of requests.keys()) {
        const request = lookup(id)
        if (request?.status === 'pending') pending.push({requestId:id, deviceName:request.deviceName})
      }
      return pending
    },
    listDevices() {
      const active = []
      for (const {deviceId, deviceName, expiresAt} of devices.values()) {
        if (now() >= expiresAt) revokeDevice(deviceId)
        else active.push({deviceId, deviceName, expiresAt})
      }
      return active
    },
    approvePairing,
    denyPairing(id) {
      const request = lookup(id)
      if (request?.status !== 'pending') return false
      request.status = 'denied'
      return true
    },
    revokeDevice, revokeAllDevices,
    publishSnapshot(next) {
      if (!server?.listening) return
      snapshot = structuredClone(next)
      publishedAt = now()
      broadcast()
    },
    async close() {
      // Closing during DNS resolution can suppress the listening event.
      if (starting) await starting.catch(() => {})
      clearInterval(heartbeat)
      revokeAllDevices()
      snapshot = origin = null
      if (!server) return
      await new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
      })
      server = null
    },
  }
}
