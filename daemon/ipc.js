import {createServer, createConnection} from 'node:net'
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto'
import {chmodSync, lstatSync, mkdirSync} from 'node:fs'
import {homedir, tmpdir} from 'node:os'
import {dirname, join, isAbsolute} from 'node:path'
import {EventEmitter, once} from 'node:events'

const frameLimit = 2 * 1024 * 1024
const windows = process.platform === 'win32'
const hash = value => createHash('sha256').update(value).digest()
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isVersion = value => Number.isSafeInteger(value) && value >= 0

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
} = {}) {
  const path = endpoint(socketPath)
  checkLimit(maxFrameBytes)
  const events = new EventEmitter()
  let tokens = credentials(publishToken, readToken)
  const clients = new Set()
  const subscribers = new Set()
  let publisher = null
  let epoch = null
  let snapshot = null
  let lastSnapshotAt = null
  let lastContactAt = null
  let deadline, expiry

  function state() {
    return {epoch, publisherStatus: publisher ? 'connected' : 'disconnected',
      needsFullSync: !publisher || snapshot === null, lastContactAt, lastSnapshotAt, snapshot}
  }

  function changed() {
    for (const notify of subscribers) notify()
    events.emit('changed')
  }

  function clearSnapshot() {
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
    epoch = nextEpoch
    clearSnapshot()
    contact()
    changed()
  }

  const server = createServer(socket => {
    clients.add(socket)
    let role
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
        if (frame.type !== 'auth' || !expected || typeof frame.token !== 'string' ||
            !timingSafeEqual(hash(frame.token), expected)) {
          return socket.end('{"error":"unauthorized"}\n')
        }
        if (frame.role === 'publisher') {
          const next = frame.epoch ?? (epoch ?? 0) + 1
          if (!isVersion(next) || (epoch !== null && next <= epoch)) {
            return socket.end('{"error":"stale_epoch"}\n')
          }
          begin(socket, next)
        }
        role = frame.role
        socket.setTimeout(0)
        return reply({epoch})
      }
      if (role === 'reader') {
        if (frame.type === 'subscribe') subscribers.add(notify)
        else if (frame.type !== 'read') return reject('forbidden')
        return reply(state())
      }
      if (socket !== publisher) return socket.destroy()
      if (frame.type === 'heartbeat') {
        contact()
        return reply({epoch})
      }
      if (frame.type !== 'publish') return reject('forbidden')
      if (!isVersion(frame.epoch) || frame.epoch < epoch) return reject('stale_epoch')
      if (frame.full !== true) return reject('full_sync_required')
      const next = frame.snapshot
      if (!isObject(next) || !isVersion(next.snapshotVersion)) return reject('invalid_snapshot')
      if (frame.epoch === epoch && snapshot && next.snapshotVersion <= snapshot.snapshotVersion) {
        return reject('stale_snapshot')
      }
      const now = new Date().toISOString()
      // Reject anything that would no longer fit in a read response.
      try {
        encode({...state(), epoch: frame.epoch, publisherStatus: 'disconnected', needsFullSync: false,
          lastSnapshotAt: now, lastContactAt: now, snapshot: next}, maxFrameBytes)
      } catch (error) {
        return reject(error.message === 'frame_too_large' ? 'frame_too_large' : 'invalid_snapshot')
      }
      if (frame.epoch > epoch) begin(socket, frame.epoch)
      snapshot = next
      lastSnapshotAt = now
      contact()
      reply({epoch, snapshotVersion: next.snapshotVersion})
      changed()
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
