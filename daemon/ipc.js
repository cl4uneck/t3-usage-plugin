import {createServer, createConnection} from 'node:net'
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto'
import {chmodSync, lstatSync, mkdirSync} from 'node:fs'
import {homedir, tmpdir} from 'node:os'
import {dirname, join, isAbsolute} from 'node:path'
import {EventEmitter, once} from 'node:events'
import {isDeepStrictEqual} from 'node:util'
import {validSnapshot} from '../core/projection.js'

const frameLimit = 2 * 1024 * 1024
const windows = process.platform === 'win32'
const hash = value => createHash('sha256').update(value).digest()
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isVersion = value => Number.isSafeInteger(value) && value >= 0
const isEpoch = value => isVersion(value) || (typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value))

function grantFor(grants, token) {
  const profile = typeof grants === 'function' ? grants(token) : grants.get(token)
  if (!isObject(profile) || profile.revoked || (profile.expiresAt != null &&
      !(new Date(profile.expiresAt).getTime() > Date.now()))) return null
  const permissions = profile.permissions ?? profile
  if (!Array.isArray(permissions.scopes) || !Array.isArray(permissions.allowedEnvironments)) return null
  return pick(permissions, ['scopes', 'allowedEnvironments', 'allowedRuns', 'allowedOperations', 'allowedTools',
    'allowAccountNames', 'allowSnapshot', 'allowHistory', 'allowAgents'])
}

function pick(row, keys) {
  return Object.fromEntries(keys.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]))
}

// An IPC reader can speak the protocol directly, without using the MCP client.
// Limit the data here as well as sending the service profile on each read.
function scopedSnapshot(snapshot, permissions) {
  if (!snapshot || !permissions.allowedEnvironments.includes(snapshot.environment)) return null
  const allowed = scope => permissions.scopes.includes(scope + ':read')
  const quotas = allowed('quota') || allowed('advice') || (allowed('display') && permissions.allowSnapshot)
  const history = permissions.allowHistory === true
  const visible = row => !row.hidden && (row.environment === undefined || row.environment === snapshot.environment)
  const result = pick(snapshot, ['environment', 'epoch', 'sequence', 'snapshotVersion', 'source', 'generatedAt',
    'expiresAt', 'freshnessMs', 'coverage'])
  const measurement = ['quality', 'checkedAt', 'validUntil', 'reenabledAt']
  if (allowed('inventory')) result.providers = (snapshot.providers ?? []).filter(visible)
    .map(row => pick(row, ['provider', 'driver', 'capabilities']))
  if (quotas || allowed('inventory') || (allowed('usage') && history)) {
    result.accounts = snapshot.accounts.filter(visible).map(row => {
      const account = pick(row, ['provider', 'account', 'status', ...measurement])
      if (permissions.allowAccountNames) account.displayAlias = row.displayAlias
      if (quotas) account.groups = (row.groups ?? []).filter(visible).map(group => ({
        group:group.group, requiredWindows:group.requiredWindows,
        partial:group.partial || group.windows.some(item => !visible(item)),
        windows:group.windows.filter(visible).map(item => {
          const win = pick(item, ['window', 'period', 'unit', ...measurement, 'remaining', 'limit',
            'resetsAt', 'resetState', 'observedAt', 'basis'])
          if (item.forecast) win.forecast = pick(item.forecast, history ? ['risk', 'depletionAt', 'samples'] : ['risk'])
          return win
        }),
      }))
      return account
    })
  }
  if (allowed('advice') && snapshot.policy?.routes) result.policy = {
    ...pick(snapshot.policy, ['version', 'minRemainingPercent', 'allowPaid']),
    routes:snapshot.policy.routes.filter(visible).map(row => pick(row, ['provider', 'account', 'group',
      'roles', 'complexities', 'models', 'paid', 'priority'])),
  }
  if (allowed('usage') && history) result.usage = (snapshot.usage ?? []).filter(row => visible(row) &&
    Array.isArray(row.sources) && row.sources.every(item => visible(item) &&
      result.accounts.some(account => account.provider === item.provider && account.account === item.account)))
    .map(row => ({...pick(row, ['range', 'driver', 'model', 'start', 'end', 'uncachedInput', 'cacheRead',
      'cacheWrite', 'output', 'estimatedUsd', 'pricing']), sources:row.sources.map(item => pick(item, ['provider', 'account']))}))
  if (allowed('agents') && permissions.allowAgents) {
    const agents = (snapshot.agents ?? []).filter(row => permissions.allowedRuns?.includes(row.run) &&
      (row.environment === undefined || row.environment === snapshot.environment))
    const incomplete = new Set(agents.filter(row => row.hidden || row.complete !== true).map(row => row.run))
    result.agents = agents.filter(visible).map(row => {
      const agent = pick(row, ['run', 'agent', 'parent', 'role', 'ownTokens', 'inclusiveTokens', 'attribution', 'complete'])
      if (incomplete.has(row.run)) Object.assign(agent, {parent:null, inclusiveTokens:null, complete:false})
      return agent
    })
  }
  return result
}

function checkLimit(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > frameLimit) {
    throw new RangeError('Invalid IPC frame limit')
  }
}

function endpoint(path) {
  if (path === undefined) {
    if (windows) return '\\\\.\\pipe\\t3-usage-monitor-' + hash(homedir()).toString('hex').slice(0, 16)
    return join(tmpdir(), 't3-usage-monitor-' + process.getuid(), 'monitor.sock')
  }
  if (typeof path !== 'string' || path.includes('\0') ||
      (windows ? !/^\\\\\.\\pipe\\[^\\/]+$/i.test(path) : !isAbsolute(path))) {
    throw new Error('Invalid local IPC path')
  }
  return path
}

function prepareDirectory(path) {
  const dir = dirname(path)
  mkdirSync(dir, {recursive: true, mode: 0o700})
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    throw new Error('IPC requires a private 0700 directory')
  }
}

// Measure bytes before decoding, including when a UTF-8 character crosses chunks.
function receive(socket, limit, handle) {
  let buffer = Buffer.alloc(0)
  let used = 0
  socket.on('data', chunk => {
    let start = 0
    while (start < chunk.length && !socket.destroyed) {
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline
      const size = used + end - start
      if (size > limit) return socket.destroy()
      if (size > buffer.length) {
        const next = Buffer.allocUnsafe(Math.min(limit, Math.max(size, buffer.length * 2)))
        buffer.copy(next, 0, 0, used)
        buffer = next
      }
      chunk.copy(buffer, used, start, end)
      used = size
      if (newline < 0) return
      let frame
      try {
        frame = JSON.parse(buffer.toString('utf8', 0, used))
      } catch {
        return socket.destroy()
      }
      if (!isObject(frame)) return socket.destroy()
      used = 0
      handle(frame)
      start = end + 1
    }
  })
}

function encode(frame, limit) {
  const json = JSON.stringify(frame)
  if (Buffer.byteLength(json) > limit) throw new Error('frame_too_large')
  return json + '\n'
}

function credentials(publishToken, readToken) {
  if (![publishToken, readToken].every(token => typeof token === 'string' && token.length)) {
    throw new Error('Both IPC tokens are required')
  }
  const publisher = hash(publishToken)
  const reader = hash(readToken)
  if (timingSafeEqual(publisher, reader)) throw new Error('IPC tokens must be distinct')
  return {publisher, reader}
}

// Each authenticated connection has one immutable role. Readers subscribe to
// invalidations only and fetch the latest state explicitly with read().
export function createIpcServer({
  socketPath, publishToken, readToken, timeoutMs = 90_000, maxFrameBytes = frameLimit,
  readerGrants, publisherGrants, requireNormalized = false,
} = {}) {
  const path = endpoint(socketPath)
  checkLimit(maxFrameBytes)
  const events = new EventEmitter()
  let tokens = credentials(publishToken ?? (publisherGrants || readerGrants ? randomBytes(32).toString('hex') : undefined),
    readToken ?? (readerGrants ? randomBytes(32).toString('hex') : undefined))
  const clients = new Set()
  const subscribers = new Set()
  let publisher = null
  let epoch = null
  let publisherEpoch = 0
  let authoritative = false
  let localSnapshot = false
  const retired = new Set()
  let snapshot = null
  let lastSnapshotAt = null
  let lastContactAt = null
  let deadline, expiry

  function state() {
    const connected = publisher || authoritative
    return {epoch, publisherStatus: connected ? 'connected' : 'disconnected',
      needsFullSync: !connected || snapshot === null, lastContactAt, lastSnapshotAt,
      snapshot:!connected && snapshot?.environment ? {...snapshot, source:'disconnected'} : snapshot}
  }

  function changed() {
    for (const notify of subscribers) notify()
    events.emit('changed')
  }

  function clearSnapshot() {
    authoritative = localSnapshot = false
    snapshot = lastSnapshotAt = lastContactAt = null
    clearTimeout(expiry)
  }

  function contact() {
    lastContactAt = new Date().toISOString()
    clearTimeout(deadline)
    deadline = setTimeout(disconnect, timeoutMs)
  }

  function disconnect() {
    if (!publisher) return
    clearTimeout(deadline)
    publisher.destroy()
    publisher = null
    if (snapshot) {
      const remaining = Date.parse(lastContactAt) + 30 * 60_000 - Date.now()
      expiry = setTimeout(() => {
        clearSnapshot()
        changed()
      }, Math.max(0, remaining)).unref()
    }
    changed()
  }

  function begin(socket, nextEpoch) {
    if (publisher !== socket) publisher?.destroy()
    publisher = socket
    epoch = publisherEpoch = nextEpoch
    clearSnapshot()
    contact()
    changed()
  }

  function setAuthoritativeSnapshot(value, {epoch:nextEpoch = value?.epoch,
    sequence = value?.sequence ?? value?.snapshotVersion, source = 'collector', allowUnchanged = false} = {}) {
    if (!isEpoch(nextEpoch) || !isVersion(sequence) || !isObject(value) ||
        (value.epoch !== undefined && !isEpoch(value.epoch)) ||
        (value.sequence !== undefined && value.sequence !== sequence) ||
        (value.snapshotVersion !== undefined && value.snapshotVersion !== sequence))
      throw new Error('invalid_snapshot')
    const legacy = !requireNormalized && !readerGrants && source === 'publisher' &&
      value.environment === undefined && value.accounts === undefined && Array.isArray(value.sources) &&
      value.sources.length > 0 && value.sources.every(row => isObject(row) && typeof row.id === 'string' && row.id)
    if (!legacy && !validSnapshot(value)) throw new Error('invalid_snapshot')
    if (source !== 'publisher' && publisher) throw new Error('publisher_active')
    if (retired.has(nextEpoch) || (isVersion(epoch) && isVersion(nextEpoch) && nextEpoch < epoch))
      throw new Error('stale_epoch')
    const next = structuredClone(value)
    if (!legacy) {
      delete next.now
      delete next.rows
      Object.assign(next, {epoch:String(nextEpoch), sequence, snapshotVersion:sequence})
    }
    if (nextEpoch === epoch && snapshot && sequence <= snapshot.snapshotVersion) {
      if (!allowUnchanged || !localSnapshot || !isDeepStrictEqual(snapshot, next)) throw new Error('stale_snapshot')
      if (!authoritative) {
        authoritative = true
        changed()
      }
      return
    }
    const now = new Date().toISOString()
    encode({...state(), epoch:nextEpoch, publisherStatus:'disconnected', needsFullSync:false,
      lastSnapshotAt:now, lastContactAt:now, snapshot:next}, maxFrameBytes)
    if (epoch !== null && epoch !== nextEpoch) retired.add(epoch)
    epoch = nextEpoch
    if (isVersion(epoch)) publisherEpoch = epoch
    clearTimeout(expiry)
    localSnapshot = source !== 'publisher'
    authoritative = localSnapshot && source !== 'disconnected'
    snapshot = next
    lastContactAt = lastSnapshotAt = now
    if (publisher) contact()
    changed()
  }

  const server = createServer(socket => {
    clients.add(socket)
    let role, grantToken, publisherGrant
    let queued = false
    function notify() {
      if (queued || !socket.writable) return
      if (!socket.writableNeedDrain) return socket.write('{"event":"changed"}\n')
      queued = true
      socket.once('drain', () => {
        queued = false
        notify()
      })
    }
    socket.setTimeout(5_000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      subscribers.delete(notify)
      clients.delete(socket)
      if (publisher === socket) disconnect()
    })
    function reply(frame) {
      if (socket.writableNeedDrain) return socket.destroy()
      socket.write(encode(frame, maxFrameBytes))
    }
    const reject = error => reply({error})

    function handle(frame) {
      if (!role) {
        const expected = frame.role === 'publisher' ? tokens.publisher :
          frame.role === 'reader' ? tokens.reader : null
        if (frame.type !== 'auth' || !expected || typeof frame.token !== 'string' || !frame.token)
          return socket.end('{"error":"unauthorized"}\n')
        let permissions
        if (frame.role === 'reader' && readerGrants) {
          grantToken = frame.token
          permissions = grantFor(readerGrants, grantToken)
          if (!permissions) return socket.end('{"error":"unauthorized"}\n')
        } else if (!timingSafeEqual(hash(frame.token), expected)) {
          if (frame.role !== 'publisher' || !publisherGrants || !grantFor(publisherGrants, frame.token))
            return socket.end('{"error":"unauthorized"}\n')
          publisherGrant = frame.token
        }
        if (frame.role === 'publisher') {
          const next = frame.epoch ?? publisherEpoch + 1
          if (!isVersion(next) || (epoch !== null && next <= publisherEpoch)) {
            return socket.end('{"error":"stale_epoch"}\n')
          }
          begin(socket, next)
        }
        role = frame.role
        socket.setTimeout(0)
        return reply({epoch, permissions})
      }
      if (role === 'reader') {
        if (frame.type === 'subscribe') subscribers.add(notify)
        else if (frame.type !== 'read') return reject('forbidden')
        if (!readerGrants) return reply(state())
        const permissions = grantFor(readerGrants, grantToken)
        if (!permissions) return socket.end('{"error":"unauthorized"}\n')
        const sync = state()
        return reply({...sync, permissions, snapshot:scopedSnapshot(sync.snapshot, permissions)})
      }
      if (socket !== publisher) return socket.destroy()
      const profile = publisherGrant && grantFor(publisherGrants, publisherGrant)
      if (publisherGrant && !profile) return socket.end('{"error":"unauthorized"}\n')
      if (frame.type === 'heartbeat') {
        contact()
        return reply({epoch})
      }
      if (frame.type !== 'publish') return reject('forbidden')
      if (!isVersion(frame.epoch) || frame.epoch < epoch) return reject('stale_epoch')
      if (frame.full !== true) return reject('full_sync_required')
      const next = frame.snapshot
      if (!isObject(next) || !isVersion(next.snapshotVersion)) return reject('invalid_snapshot')
      if (profile && !profile.allowedEnvironments.includes(next.environment)) return reject('forbidden')
      try {
        setAuthoritativeSnapshot(next, {epoch:frame.epoch, sequence:next.snapshotVersion, source:'publisher'})
      } catch (error) {
        return reject(['stale_snapshot', 'stale_epoch', 'frame_too_large'].includes(error.message)
          ? error.message : 'invalid_snapshot')
      }
      reply({epoch, snapshotVersion: next.snapshotVersion})
    }
    receive(socket, maxFrameBytes, frame => {
      if (socket.writableEnded) return socket.destroy()
      try { handle(frame) } catch { socket.destroy() }
    })
  })
  server.maxConnections = 32

  function closeClients(clear) {
    for (const socket of clients) socket.destroy()
    subscribers.clear()
    if (clear) clearSnapshot()
    disconnect()
  }

  return Object.assign(events, {
    socketPath: path,
    setAuthoritativeSnapshot,
    markOffline() {
      if (publisher || !localSnapshot || !authoritative) return
      authoritative = false
      changed()
    },
    getState: () => structuredClone(state()),
    async start() {
      if (!windows) prepareDirectory(path)
      server.listen({path})
      await once(server, 'listening')
      if (!windows) {
        try { chmodSync(path, 0o600) }
        catch (error) {
          server.close()
          throw error
        }
      }
    },
    revokeAccess({clearSnapshot = true} = {}) {
      const fresh = {publishToken: randomBytes(32).toString('hex'), readToken: randomBytes(32).toString('hex')}
      tokens = credentials(fresh.publishToken, fresh.readToken)
      if (readerGrants instanceof Map) readerGrants.clear()
      if (publisherGrants instanceof Map) publisherGrants.clear()
      closeClients(clearSnapshot)
      events.emit('revoked')
      return fresh
    },
    async close() {
      closeClients(true)
      if (server.listening) await new Promise(resolve => server.close(resolve))
    },
  })
}

// One client per connection. The server assigns a new epoch if omitted.
export function createIpcClient({
  socketPath, role = 'reader', token, epoch, heartbeatMs = 30_000, maxFrameBytes = frameLimit,
} = {}) {
  const path = endpoint(socketPath)
  checkLimit(maxFrameBytes)
  const client = new EventEmitter()
  const pending = []
  let socket, timer

  function request(frame) {
    return new Promise((resolve, reject) => {
      if (!socket?.writable) throw new Error('disconnected')
      if (pending.length >= 32) throw new Error('busy')
      socket.write(encode(frame, maxFrameBytes))
      pending.push({resolve, reject})
    })
  }

  return Object.assign(client, {
    async connect() {
      if (socket) throw new Error('Client already used')
      socket = createConnection({path})
      socket.on('error', () => socket.destroy())
      socket.once('close', () => {
        clearInterval(timer)
        for (const call of pending.splice(0)) call.reject(new Error('disconnected'))
        client.emit('close')
      })
      receive(socket, maxFrameBytes, frame => {
        if (frame.event === 'changed') return client.emit('changed')
        const call = pending.shift()
        if (!call) return socket.destroy()
        if (frame.error) return call.reject(new Error(frame.error))
        if (role === 'publisher') epoch = frame.epoch
        call.resolve(frame)
      })
      try {
        const result = await request({type: 'auth', role, token, epoch})
        if (role === 'publisher' && heartbeatMs > 0) {
          timer = setInterval(() => client.heartbeat().catch(() => socket.destroy()), heartbeatMs)
        }
        return result
      } catch (error) {
        socket.destroy()
        throw error
      }
    },
    read: () => request({type: 'read'}),
    subscribe: () => request({type: 'subscribe'}),
    heartbeat: () => request({type: 'heartbeat'}),
    publish: (snapshot, options = {}) => request({
      type: 'publish', epoch: options.epoch ?? epoch, full: options.full ?? true, snapshot,
    }),
    close: () => socket?.destroy(),
  })
}
