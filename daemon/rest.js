import {createServer, STATUS_CODES} from 'node:http'
import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto'
import {URLSearchParams} from 'node:url'
import * as api from '../core/projection.js'
import {popoutScript, renderServicePopoutHtml} from './popout-view.js'
import {displayCredential} from './obs.js'

const identifier = /^[A-Za-z0-9_-]{1,64}$/
const operations = {
  health:(state, params, permissions) => api.queryHealth(state, permissions),
  providers:api.queryProviders, accounts:api.queryAccounts, quotas:api.queryQuotas,
  resets:api.queryResets, forecast:api.queryForecast, usage:api.queryUsage, agents:api.queryAgents,
  recommendations:api.queryRecommendations, budget:api.queryBudget,
  snapshot:api.querySnapshot, events:api.queryEvents
}
const errors = {
  400:'invalid_argument', 401:'unauthenticated', 403:'forbidden', 404:'not_found',
  405:'method_not_allowed', 409:'cursor_expired', 429:'rate_limited', 503:'unavailable'
}
const hash = value => createHash('sha256').update(value).digest()
const scriptHash = hash(popoutScript).toString('base64')

function problem(res, status, retry = 1) {
  if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer')
  if (status === 405) res.setHeader('Allow', 'GET')
  if (status === 429) res.setHeader('Retry-After', retry)
  res.writeHead(status, {'Content-Type':'application/problem+json'})
  res.end(JSON.stringify({type:'about:blank', title:STATUS_CODES[status], status,
    code:errors[status], requestId:randomUUID()}))
}

function parseParams(query) {
  const params = Object.create(null)
  for (const [key, value] of new URLSearchParams(query)) {
    if (Object.hasOwn(params, key)) return null
    if (key === 'limit' || key === 'minRemainingPercent') {
      if (!/^\d+(?:\.\d+)?$/.test(value) || (key === 'limit' && value.includes('.'))) return null
      params[key] = Number(value)
    } else if (key === 'allowPaid') {
      if (value !== 'true' && value !== 'false') return null
      params[key] = value === 'true'
    } else params[key] = value
  }
  return params.environment && identifier.test(params.environment) ? params : null
}

const DEFAULT_CACHE_TTL_MS = 500

// Never serve a projection past a time boundary, even if the publisher is quiet.
function cacheDeadline(state, ttlMs = DEFAULT_CACHE_TTL_MS) {
  const now = Date.now()
  let until = now + ttlMs
  if (state.now != null) return until // frozen publisher clock
  function cap(value) {
    if (value > now && value < until) until = value
  }
  function measurement(row) {
    const checked = Date.parse(row.checkedAt)
    cap(checked)
    cap(checked + state.freshnessMs)
    cap(Date.parse(row.validUntil))
    cap(Date.parse(row.resetsAt))
    cap(Date.parse(row.observedAt))
  }
  cap(Date.parse(state.expiresAt))
  cap(Date.parse(state.generatedAt) + 60_000)
  for (const account of state.accounts ?? []) {
    measurement(account)
    for (const group of account.groups ?? []) for (const row of group.windows ?? []) measurement(row)
  }
  return until
}

function sendEvent(stream, {epoch, sequence, kind}) {
  const {res} = stream
  if (res.writableEnded || res.destroyed) return
  const frame = 'id: ' + epoch + ':' + sequence + '\nevent: monitor\ndata: ' +
    JSON.stringify({epoch, sequence, kind}) + '\n\n'
  if (res.writableNeedDrain) stream.pending = frame
  else res.write(frame)
}

function subscribe(res, token, environment, data, lastId) {
  const stream = {res, environment}
  token.streams.add(stream)
  res.writeHead(200, {'Content-Type':'text/event-stream', Connection:'keep-alive'})
  const missed = lastId && lastId !== data.epoch + ':' + data.sequence
  sendEvent(stream, missed && data.kind === 'changed' ? {...data, kind:'resync'} : data)
  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) return
    if (!res.writableNeedDrain) res.write(': keepalive\n\n')
  }, 20_000).unref()
  res.on('drain', () => {
    if (stream.pending && !res.writableEnded && !res.destroyed) res.write(stream.pending)
    stream.pending = null
  })
  res.once('close', () => {
    clearInterval(heartbeat)
    token.streams.delete(stream)
  })
}

// Readers return the daemon's already published, normalized state for an
// environment. They never collect provider data. No socket opens until start().
export function createRestServer({
  getSnapshot, getHealthState = getSnapshot, host = '127.0.0.1', port = 0,
  rateLimitPerMin = 120, enablePopoutView = false, cacheTtlMs = DEFAULT_CACHE_TTL_MS
} = {}) {
  if (host !== '127.0.0.1') throw new Error('REST requires IPv4 loopback')
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid port')
  if (!Number.isSafeInteger(rateLimitPerMin) || rateLimitPerMin < 1) throw new RangeError('Invalid rate limit')
  if (!Number.isSafeInteger(cacheTtlMs) || cacheTtlMs < 1 || cacheTtlMs > 60_000) throw new RangeError('Invalid cache TTL')
  if (typeof getSnapshot !== 'function' || typeof getHealthState !== 'function')
    throw new TypeError('Missing state reader')

  const tokens = new Map()
  const grants = new Map()
  const reads = new Map()
  let authority

  function issueToken({id, permissions, ttlMs = null}) {
    if (typeof id !== 'string' || !id || tokens.has(id)) throw new Error('Invalid or duplicate token ID')
    if (ttlMs !== null && (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 2_147_483_647))
      throw new RangeError('Invalid grant lifetime')
    const secret = randomBytes(32).toString('base64url')
    const createdAt = Date.now()
    const expiresAt = ttlMs == null ? null : createdAt + ttlMs
    const profile = structuredClone(permissions)
    grants.set(id, {id, tokenId:id, scopes:profile?.scopes ?? [], allowedEnvironments:profile?.allowedEnvironments ?? [],
      createdAt, expiresAt, revoked:false})
    tokens.set(id, {id, digest:hash(secret), permissions:profile, expiresAt,
      expiry:ttlMs && setTimeout(() => revokeToken(id), ttlMs).unref(),
      streams:new Set(), cache:new Map(), reset:0, count:0})
    return secret
  }

  function issueDisplayGrant({environment = 'local', ttlMs = 12 * 60 * 60_000} = {}) {
    if (typeof environment !== 'string' || !identifier.test(environment) || ttlMs == null)
      throw new Error('Invalid display grant')
    const id = randomUUID()
    const token = issueToken({id, ttlMs, permissions:{scopes:['display:read'], allowedEnvironments:[environment],
      allowSnapshot:true}})
    return {id, tokenId:id, token, environment, expiresAt:tokens.get(id).expiresAt}
  }

  function valid(token) {
    if (tokens.get(token.id) !== token) return false
    if (token.expiresAt === null || Date.now() < token.expiresAt) return true
    revokeToken(token.id)
    return false
  }

  function revokeToken(id) {
    const token = tokens.get(id)
    if (!token) return false
    tokens.delete(id)
    clearTimeout(token.expiry)
    grants.get(id).revoked = true
    if (grants.size > tokens.size + 256) {
      for (const [key, grant] of grants) if (grant.revoked) { grants.delete(key); break }
    }
    token.cache.clear()
    for (const {res} of token.streams) {
      if (res.writableNeedDrain) res.destroy()
      else res.end()
    }
    token.streams.clear()
    if (!tokens.size) reads.clear()
    return true
  }

  function revokeAll() {
    for (const id of tokens.keys()) revokeToken(id)
    reads.clear()
  }

  async function authenticate(req) {
    const value = await displayCredential(req, 't3_um_display_session')
    if (!value || !/^[\w-]{43}$/.test(value)) return
    const digest = hash(value)
    const cookie = req.method === 'GET' && req.headers.authorization === undefined
    for (const token of tokens.values()) {
      const expected = cookie ? token.cookieDigest : token.digest
      if (expected && timingSafeEqual(expected, digest) && valid(token)) return token
    }
  }

  // The publisher supplies the routing alias separately from the closed
  // Changed payload. An unscoped event must never be sent to every display.
  function publishEvent({environment, epoch, sequence, kind}) {
    if (typeof environment !== 'string' || !identifier.test(environment) ||
        typeof epoch !== 'string' || !identifier.test(epoch) || !Number.isSafeInteger(sequence) ||
        sequence < 0 || !['changed', 'resync', 'offline'].includes(kind)) return false
    reads.delete('health:' + environment)
    reads.delete('snapshot:' + environment)
    for (const token of tokens.values()) {
      for (const stream of token.streams) {
        if (stream.environment === environment) sendEvent(stream, {epoch, sequence, kind})
      }
    }
    return true
  }

  // Coalesce concurrent cold reads across grants. Only raw published state is
  // shared. A publication invalidates even a read that is still in flight.
  function read(key, reader, environment) {
    let entry = reads.get(key)
    if (!entry || Date.now() >= entry.until) {
      entry = {until:Infinity, generation:Symbol()}
      reads.set(key, entry)
      let timer
      const timeout = new Promise(resolve => { timer = setTimeout(resolve, 2000).unref() })
      entry.ready = Promise.race([Promise.resolve().then(() => reader(environment)), timeout]).then(state => {
        entry.until = state ? cacheDeadline(state, cacheTtlMs) : 0
        return state
      }).catch(() => {
        entry.until = 0
      }).finally(() => {
        clearTimeout(timer)
        setTimeout(() => {
          if (reads.get(key) === entry) reads.delete(key)
        }, cacheTtlMs).unref()
      })
    }
    return entry
  }

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    if (req.headersDistinct.host?.length !== 1 || req.headers.host !== authority ||
        (req.headers.origin !== undefined && req.headers.origin !== 'http://' + authority))
      return problem(res, 403)
    const login = req.method === 'POST' && req.url === '/popout/session' && enablePopoutView === true
    if (!login && req.method !== 'GET') return problem(res, 405)
    if (req.url.length > 4096 || !req.url.startsWith('/') || req.url.includes('#')) return problem(res, 400)
    const [path, query] = req.url.split(/\?(.*)/s)
    if (path === '/display/popout' || path === '/popout') {
      if (enablePopoutView !== true) return problem(res, 404)
      if (query) return problem(res, 400)
      // Static sign-in shell only. The browser supplies its own display grant.
      const html = renderServicePopoutHtml({apiBase:'/api/v1'})
      res.writeHead(200, {'Content-Type':'text/html; charset=utf-8', 'Referrer-Policy':'no-referrer',
        'Content-Security-Policy':"default-src 'none'; connect-src 'self'; script-src 'sha256-" +
          scriptHash + "'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"})
      return res.end(html)
    }

    const token = await authenticate(req)
    if (!token) return problem(res, 401)
    const now = Date.now()
    if (now >= token.reset) {
      token.reset = now + 60_000
      token.count = 0
    }
    if (++token.count > rateLimitPerMin) return problem(res, 429, Math.ceil((token.reset - now) / 1000))
    if (login) {
      const {permissions} = token
      if (permissions?.scopes?.length !== 1 || permissions.scopes[0] !== 'display:read' ||
          permissions.allowSnapshot !== true) return problem(res, 403)
      const cookie = randomBytes(32).toString('base64url')
      token.cookieDigest = hash(cookie)
      res.setHeader('Set-Cookie', 't3_um_display_session=' + cookie + '; HttpOnly; SameSite=Strict; Path=/api/v1')
      return res.writeHead(204).end()
    }
    const name = path.replace(/^\/(?:api\/v1\/)?/, '')
    if (name === 'help') {
      if (query) return problem(res, 400)
      res.writeHead(200, {'Content-Type':'application/json'})
      return res.end(JSON.stringify({method:'GET', base:'/api/v1', required:['environment'],
        paths:Object.keys(operations).map(key => '/' + key)}))
    }
    if (!Object.hasOwn(operations, name)) return problem(res, 404)
    const params = parseParams(query)
    if (!params || (name === 'health' && Object.keys(params).length !== 1)) return problem(res, 400)
    const {permissions} = token
    const {environment} = params
    if (!Array.isArray(permissions?.allowedEnvironments) || !permissions.allowedEnvironments.includes(environment))
      return problem(res, 403)
    if (req.headers['x-monitor-display'] && (permissions.scopes?.length !== 1 ||
        permissions.scopes[0] !== 'display:read')) return problem(res, 403)

    const health = name === 'health'
    const key = (health ? 'health:' : 'snapshot:') + environment
    const entry = read(key, health ? getHealthState : getSnapshot, environment)
    const state = await entry.ready
    if (res.destroyed) return
    if (!valid(token)) return problem(res, 401)
    if (!state || reads.get(key) !== entry) {
      // Preserve validation and scope failures even with no published state.
      const {status} = operations[name]({environment}, params, permissions)
      return problem(res, status === 400 || status === 403 ? status : 503)
    }
    if (state.environment !== environment) return problem(res, 403)
    const version = state.epoch + ':' + state.sequence
    let cached = token.cache.get(req.url)
    if (!cached || cached.version !== version || cached.generation !== entry.generation) {
      const result = operations[name](state, params, permissions)
      if (!result.ok) return problem(res, result.status)
      if (name === 'events') {
        if (token.streams.size >= 2) return problem(res, 429)
        if (typeof state.epoch !== 'string' || !identifier.test(state.epoch) ||
            !Number.isSafeInteger(state.sequence) || state.sequence < 0) return problem(res, 503)
        return subscribe(res, token, environment, result.data, req.headers['last-event-id'])
      }
      const body = JSON.stringify(api.toContractResponse(result))
      const etag = '"' + hash(JSON.stringify([token.digest.toString('hex'), req.url, body])).toString('base64url') + '"'
      cached = {version, generation:entry.generation, body, etag}
      if (!params.cursor) {
        if (token.cache.size >= 64) token.cache.delete(token.cache.keys().next().value)
        token.cache.set(req.url, cached)
      }
    }
    res.setHeader('ETag', cached.etag)
    if (name === 'snapshot') res.setHeader('Cache-Control', 'private, no-cache, must-revalidate')
    const tags = req.headers['if-none-match']?.split(',').map(tag => tag.trim().replace(/^W\//, ''))
    if (tags?.includes(cached.etag) || tags?.includes('*')) {
      res.writeHead(304)
      return res.end()
    }
    res.writeHead(200, {'Content-Type':'application/json'})
    res.end(cached.body)
  }

  const server = createServer((req, res) => handle(req, res).catch(() => {
    if (!res.headersSent) problem(res, 503)
    else res.destroy()
  }))
  server.maxConnections = 128
  return {
    issueToken, issueDisplayGrant, revokeToken, revokeAll, publishEvent,
    listGrants:() => structuredClone([...grants.values()]),
    getPopoutInfo() {
      const enabled = enablePopoutView === true && server.listening
      return {enabled, url:enabled ? 'http://' + authority + '/popout' : null}
    },
    address:() => server.address(),
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen({host, port}, () => {
          server.off('error', reject)
          resolve()
        })
      })
      const address = server.address()
      authority = host + ':' + address.port
      return {...address, url:'http://' + authority}
    },
    async close() {
      revokeAll()
      if (server.listening) await new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
      })
    }
  }
}
