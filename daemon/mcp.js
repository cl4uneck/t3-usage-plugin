import {EventEmitter} from 'node:events'
import {readFileSync, realpathSync} from 'node:fs'
import {createConnection} from 'node:net'
import {isAbsolute} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual} from 'node:util'
import {invokeMcpTool, listVisibleMcpTools, toContractResponse} from '../core/projection.js'
import * as release from '../src/version.js'

function loadCatalog() {
  try { return JSON.parse(readFileSync(new URL('../core/mcp-tools.json', import.meta.url), 'utf8')) }
  catch (err) {
    if (err.code !== 'ENOENT') throw err
    return JSON.parse(readFileSync(new URL('../docs/api/mcp-tools.json', import.meta.url), 'utf8'))
  }
}
const {tools} = loadCatalog()
const catalog = new Map(tools.map(tool => [tool.name, tool]))
const revisions = ['2024-11-05', '2025-03-26', '2025-11-25', '2026-07-28']
const modernRevision = '2026-07-28'
// MCP 2026-07-28 reserved _meta keys.
const versionKey = 'io.modelcontextprotocol/protocolVersion'
const serverInfoKey = 'io.modelcontextprotocol/serverInfo'
const serverInfo = {name:'t3-usage-monitor', version:release.VERSION ?? release.APP_VERSION}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const error = (code, message, data) => ({error:{code, message, ...(data === undefined ? {} : {data})}})
const forbidden = () => error(-32003, 'Forbidden')
const failure = text => ({result:{isError:true, content:[{type:'text', text}]}})

// Only a trusted host can attest both live grants. The standalone adapter has
// no such authority and never opens a REST connection.
export function canUseRestFallback(ipc, rest) {
  const valid = grant => grant?.verified === true && !grant.revoked &&
    (grant.expiresAt == null || new Date(grant.expiresAt).getTime() > Date.now()) &&
    (typeof grant.epoch === 'string' ? /^[\w-]{1,64}$/.test(grant.epoch) :
      Number.isSafeInteger(grant.epoch) && grant.epoch >= 0) &&
    ['scopes', 'allowedEnvironments'].every(key => Array.isArray(grant.permissions?.[key]) &&
      grant.permissions[key].length && grant.permissions[key].every(value => typeof value === 'string' && value))
  return !!(valid(ipc) && valid(rest) && ipc.epoch === rest.epoch && isDeepStrictEqual(ipc.permissions, rest.permissions))
}

// A caller can abandon a shared read even if its source ignores AbortSignal.
function cancellable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, {once:true})
    if (signal.aborted) abort()
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function isRevoked(value) {
  const code = value?.code ?? value?.error?.code ?? value?.error ?? value?.message ?? value
  return value?.revoked === true || value?.publisherStatus === 'revoked' || value?.status === 'revoked' ||
    (typeof code === 'string' && ['revoked', 'unauthorized', 'forbidden'].includes(code.toLowerCase()))
}

// One reader per publisher. Every read returns a full snapshot, but only a
// change in generation emits 'snapshot'. No polling runs between requests.
export function createResilientSnapshotReader({fetchSnapshot, maxBackoffMs = 30_000}) {
  if (!Number.isSafeInteger(maxBackoffMs) || maxBackoffMs < 1) throw new RangeError('Invalid backoff')
  const reader = new EventEmitter()
  const retired = new Set()
  let epoch, version, pending, stopped

  function stop(reason) {
    if (stopped) return
    stopped = new Error(reason)
    pending?.controller.abort(stopped)
    reader.emit(reason)
  }

  async function recover(signal) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      let state
      try {
        state = await cancellable(fetchSnapshot({signal}), signal)
      } catch (err) {
        signal.throwIfAborted()
        if (isRevoked(err)) stop('revoked')
      }
      const snapshot = state && Object.hasOwn(state, 'snapshot') ? state.snapshot : state
      if (isRevoked(state) || isRevoked(snapshot)) stop('revoked')
      signal.throwIfAborted()
      const online = state?.publisherStatus === undefined || state.publisherStatus === 'connected'
      if (snapshot && online && !state.needsFullSync && snapshot.source !== 'disconnected' && !state.error) {
        const next = state.epoch ?? snapshot.epoch
        const sequence = snapshot.snapshotVersion ?? snapshot.sequence
        const validEpoch = typeof next === 'string' ? /^[A-Za-z0-9_-]{1,64}$/.test(next) :
          Number.isSafeInteger(next) && next >= 0
        if (!validEpoch || !Number.isSafeInteger(sequence) || sequence < 0) throw new Error('invalid_snapshot')
        if (retired.has(next) || (typeof next === 'number' && next < epoch) ||
            (next === epoch && sequence < version)) throw new Error('stale_snapshot')
        const result = {...snapshot, epoch:next, snapshotVersion:sequence}
        if (next !== epoch || sequence !== version) {
          if (epoch !== undefined && next !== epoch && typeof epoch === 'string') retired.add(epoch)
          epoch = next
          version = sequence
          reader.emit('snapshot', result)
        }
        return result
      }
      if (attempt === 5) throw new Error('disconnected')
      await delay(Math.min(maxBackoffMs, 1000 * 2 ** attempt), undefined, {signal})
    }
  }

  async function read({signal} = {}) {
    if (stopped) throw stopped
    signal?.throwIfAborted()
    if (!pending) {
      const job = {controller:new AbortController(), waiters:0}
      pending = job
      job.promise = recover(job.controller.signal).finally(() => {
        if (pending === job) pending = null
      })
    }
    const job = pending
    job.waiters++
    try {
      return await (signal ? cancellable(job.promise, signal) : job.promise)
    } finally {
      if (--job.waiters === 0 && pending === job) {
        pending = null
        job.controller.abort()
      }
    }
  }
  return Object.assign(reader, {read, revoke:() => stop('revoked'), close:() => stop('close')})
}

function toolResult(name, args, snapshot, permissions) {
  for (;;) {
    const response = invokeMcpTool(name, args, snapshot, permissions)
    if (!response.ok) return response.status === 403 ? forbidden() :
      failure(response.error.code + ' ' + response.error.message)
    const structuredContent = toContractResponse(response)
    const result = {structuredContent, content:[{type:'text', text:JSON.stringify(structuredContent)}]}
    if (Buffer.byteLength(JSON.stringify(result)) <= 64 * 1024) return {result}
    // Re-project so the cursor points at the first omitted row.
    if (!Array.isArray(response.data) || response.data.length < 2)
      return failure('RESULT_TOO_LARGE Narrow the requested filters.')
    args = {...args, limit:Math.floor(response.data.length / 2)}
  }
}

// Decode UTF-8 only after assembling a complete frame. A frame
// may span chunks or share one with the next message in either encoding.
function decoder(receive, invalid) {
  const limit = 1024 * 1024
  let buffer = Buffer.alloc(0)
  let length = null
  return (chunk, eof = false) => {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (buffer.length + incoming.length > limit) {
      buffer = Buffer.alloc(0)
      return invalid(length !== null)
    }
    buffer = Buffer.concat([buffer, incoming])
    while (buffer.length) {
      if (length !== null) {
        if (buffer.length < length) break
        receive(buffer.subarray(0, length), true)
        buffer = buffer.subarray(length)
        length = null
        continue
      }
      const newline = buffer.indexOf(10)
      if (newline < 0 && !eof) break
      const line = buffer.subarray(0, newline < 0 ? buffer.length : newline)
      if (line.length > limit) return invalid(false)
      const text = line.toString().trim()
      if (/^content-length:/i.test(text)) {
        const end = /\r?\n\r?\n/.exec(buffer.toString('latin1', 0, 8192))
        if (!end && buffer.length < 8192) break
        const match = /^content-length:\s*(\d+)$/i.exec(text)
        if (!end || !match || !Number(match[1]) || Number(match[1]) > limit) return invalid(true)
        length = Number(match[1])
        buffer = buffer.subarray(end.index + end[0].length)
      } else {
        buffer = newline < 0 ? Buffer.alloc(0) : buffer.subarray(newline + 1)
        if (text) receive(line, false)
      }
    }
    if (buffer.length > limit || (eof && (length !== null || buffer.length))) invalid(length !== null)
  }
}

export function createMcpServer({getSnapshot, getPermissions, getCatalogPermissions, onRevoked, protocolVersion = '2025-03-26',
  input = process.stdin, output = process.stdout}) {
  const active = new Map()
  const {promise:closed, resolve:finish} = Promise.withResolvers()
  let ended = false, revoked = false, framed = false, initialized = false
  let unsubscribe

  function send(message, frame) {
    if (ended || !output.writable) return
    const json = JSON.stringify({jsonrpc:'2.0', ...message})
    const ready = output.write(frame ? 'Content-Length: ' + Buffer.byteLength(json) + '\r\n\r\n' + json : json + '\n')
    if (!ready) input.pause()
  }
  function resume() { if (!ended) input.resume() }
  function cancel(id) {
    const controller = active.get(id)
    active.delete(id)
    controller?.abort()
  }
  function revoke() {
    if (revoked || ended) return
    revoked = true
    for (const [id, controller] of active) {
      cancel(id)
      send({id, ...forbidden()}, controller.frame)
    }
    if (initialized) send({method:'notifications/tools/list_changed'}, framed)
  }
  function close() {
    if (ended) return
    ended = true
    for (const id of active.keys()) cancel(id)
    input.off('data', data).off('end', eof).off('close', eof).off('error', close).pause()
    output.off('drain', resume).off('close', close)
    if (typeof unsubscribe === 'function') unsubscribe()
    if (output.writable && output !== process.stdout) output.end()
    finish()
  }

  // MCP 2026-07-28: every request may carry its own revision. Validate it
  // before any permission check, snapshot read or tool execution.
  const capsKey = 'io.modelcontextprotocol/clientCapabilities'
  async function request(method, params, signal) {
    let modern = false
    if (method !== 'initialize') {
      const meta = params._meta
      if (meta !== undefined && !object(meta)) return error(-32602, 'Invalid params')
      const requested = meta?.[versionKey]
      if (requested !== undefined) {
        if (typeof requested !== 'string') return error(-32602, 'Invalid params')
        if (!revisions.includes(requested)) return error(-32022, 'Unsupported protocol version',
          {supported:[...revisions], requested:requested.slice(0, 64)})
        modern = requested >= modernRevision
      }
      if (modern && !object(meta[capsKey])) return error(-32602, 'Invalid params')
    }
    let response
    try { response = await handle(method, params, signal) }
    catch (err) {
      if (!modern) throw err
      if (isRevoked(err)) revoke()
      response = failure('UNAVAILABLE Check the local publisher.')
    }
    if (!modern || !response.result) return response
    // Visible tools follow live permissions, so clients must not reuse a list.
    const cache = method === 'tools/list' ? {ttlMs:0, cacheScope:'private'} : {}
    return {result:{resultType:'complete', ...cache, ...response.result,
      _meta:{...response.result._meta, [serverInfoKey]:serverInfo}}}
  }

  async function handle(method, params, signal) {
    if (method === 'initialize') {
      const preferred = revisions.includes(protocolVersion) ? protocolVersion : revisions.at(-1)
      const version = revisions.includes(params.protocolVersion) ? params.protocolVersion : preferred
      return {result:{protocolVersion:version, serverInfo, capabilities:{tools:{listChanged:true}}}}
    }
    if (method === 'server/discover') {
      // Static and free of caller data. Never reads a snapshot.
      return {result:{resultType:'complete', supportedVersions:[...revisions],
        capabilities:{tools:{}}, ttlMs:300_000, cacheScope:'public',
        _meta:{[serverInfoKey]:serverInfo}}}
    }
    if (method === 'ping') return {result:{}}
    if (method !== 'tools/list' && method !== 'tools/call') return error(-32601, 'Method not found')
    const permissions = revoked ? null : method === 'tools/list' && getCatalogPermissions ?
      await cancellable(getCatalogPermissions({signal}), signal) : getPermissions()
    const visible = listVisibleMcpTools(permissions)
    if (method === 'tools/list') return {result:{tools:visible.map(name => catalog.get(name))}}
    const {name, arguments:args = {}} = params
    if (!catalog.has(name)) return error(-32602, 'Invalid params')
    if (!visible.includes(name)) return forbidden()
    if (!object(args) || typeof args.environment !== 'string' ||
        (name === 'get_agent_usage' && typeof args.run !== 'string')) return failure('BAD_REQUEST Check tool arguments.')
    if (!permissions.allowedEnvironments.includes(args.environment) ||
        (name === 'get_agent_usage' && !permissions.allowedRuns.includes(args.run))) return forbidden()
    const snapshot = await cancellable(getSnapshot(args.environment, {signal}), signal)
    signal.throwIfAborted()
    if (isRevoked(snapshot)) revoke()
    if (revoked) return forbidden()
    if (!snapshot) return failure('UNAVAILABLE Check the local publisher.')
    // Scopes and run bindings can change while IPC is in progress.
    return toolResult(name, args, snapshot, getPermissions(snapshot))
  }

  async function dispatch(message, frame) {
    const {method, id, params = {}} = message ?? {}
    if (message?.jsonrpc !== '2.0' || typeof method !== 'string' ||
        (id !== undefined && typeof id !== 'string' && !Number.isSafeInteger(id)) || active.has(id))
      return send({id:null, ...error(-32600, 'Invalid Request')}, frame)
    if (id === undefined) {
      if (method === 'notifications/initialized') initialized = true
      if (method === 'notifications/cancelled') cancel(params?.requestId)
      if (method === '$/cancelRequest') cancel(params?.id)
      return
    }
    if (!object(params)) return send({id, ...error(-32602, 'Invalid params')}, frame)
    const controller = new AbortController()
    controller.frame = frame
    active.set(id, controller)
    const timeout = setTimeout(() => controller.abort(), 2000)
    let response
    try {
      response = await request(method, params, controller.signal)
    } catch (err) {
      if (isRevoked(err)) revoke()
      response = failure('UNAVAILABLE Check the local publisher.')
    } finally {
      clearTimeout(timeout)
    }
    if (active.get(id) !== controller) return
    active.delete(id)
    send({id, ...response}, frame)
  }

  const parseError = frame => send({id:null, ...error(-32700, 'Parse error')}, frame)
  const decode = decoder((bytes, frame) => {
    framed = frame
    let message
    try { message = JSON.parse(bytes.toString('utf8')) }
    catch { return parseError(frame) }
    void dispatch(message, frame)
  }, frame => {
    parseError(frame)
    close()
  })
  function data(chunk) { decode(chunk) }
  function eof() {
    decode('', true)
    // Flush already resolved requests, without waiting on a sleeping publisher.
    setImmediate(close)
  }
  unsubscribe = onRevoked?.(revoke)
  output.on('drain', resume).once('error', close).once('close', close)
  input.once('error', close).once('end', eof).once('close', eof).on('data', data)
  return {close, closed, revoke}
}

// Registration uses operation IDs. Preserve that restriction even when two
// operations share one projection scope. History and run access are opt-in.
function cliPermissions(env) {
  const list = value => value.split(',').map(item => item.trim()).filter(Boolean)
  const requested = list(env.T3_UM_SCOPES ?? 'quotas,resets,recommendations,budget')
  const mapping = {
    quotas:'quota:read', resets:'quota:read', recommendations:'advice:read', budget:'advice:read',
    providers:'inventory:read', accounts:'inventory:read', forecast:'quota:read',
    usage:'usage:read', agents:'agents:read'
  }
  const allowedOperations = Object.keys(mapping).filter(key => requested.includes(key) ||
    (requested.includes(mapping[key]) && (key !== 'forecast' || env.T3_UM_ALLOW_HISTORY === '1')))
  return {scopes:[...new Set(allowedOperations.map(key => mapping[key]))], allowedOperations,
    allowedEnvironments:list(env.T3_UM_ENVIRONMENTS ?? 'local'),
    allowHistory:allowedOperations.some(key => key === 'forecast' || key === 'usage'),
    allowAgents:allowedOperations.includes('agents'), allowedRuns:list(env.T3_UM_ALLOWED_RUNS ?? '')}
}

function restrict(profile, grant) {
  if (!object(grant)) return {scopes:[], allowedEnvironments:[], allowedOperations:[], allowedRuns:[]}
  const intersection = (key, optional = false) => profile[key].filter(value =>
    optional && !Object.hasOwn(grant, key) || Array.isArray(grant[key]) && grant[key].includes(value))
  return {scopes:intersection('scopes'), allowedEnvironments:intersection('allowedEnvironments'),
    allowedOperations:intersection('allowedOperations', true), allowedRuns:intersection('allowedRuns'),
    allowedTools:listVisibleMcpTools(profile).filter(value => !Object.hasOwn(grant, 'allowedTools') ||
      Array.isArray(grant.allowedTools) && grant.allowedTools.includes(value)),
    allowAgents:profile.allowAgents && grant.allowAgents === true,
    allowHistory:profile.allowHistory && grant.allowHistory === true}
}

// Keep permissions attached to the exact read, never to mutable global state
// or a publisher-supplied JSON property.
const effectiveGrant = Symbol('effectiveGrant')

// Read-only side of the local IPC protocol. Never resolve a TCP endpoint or
// put credentials in the command line, stdio responses or errors.
async function readIpc(path, token, signal, requested) {
  const socket = createConnection({path, signal})
  let buffer = Buffer.alloc(0)
  let authenticated = false
  let permissions = requested
  try {
    socket.write(JSON.stringify({type:'auth', role:'reader', token}) + '\n')
    for await (const chunk of socket) {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > 2 * 1024 * 1024 + 1) throw new Error('invalid_frame')
      const end = buffer.indexOf(10)
      if (end < 0) continue
      const frame = JSON.parse(buffer.toString('utf8', 0, end))
      if (!object(frame)) throw new Error('invalid_frame')
      if (frame.error) return frame
      if (Object.hasOwn(frame, 'permissions')) permissions = restrict(permissions, frame.permissions)
      if (authenticated) {
        if (object(frame.snapshot)) frame.snapshot[effectiveGrant] = permissions
        return {...frame, permissions, [effectiveGrant]:permissions}
      }
      authenticated = true
      buffer = Buffer.alloc(0)
      socket.write('{"type":"read"}\n')
    }
    throw new Error('disconnected')
  } finally {
    socket.destroy()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const permissions = cliPermissions(process.env)
  const {T3_UM_IPC_PATH:path, T3_UM_READ_TOKEN:token} = process.env
  const local = path && (process.platform === 'win32' ? /^\\\\\.\\pipe\\[^\\/]+$/i.test(path) : isAbsolute(path))
  const read = ({signal}) => readIpc(path, token, signal, permissions)
  const reader = createResilientSnapshotReader({fetchSnapshot:read})
  const server = createMcpServer({
    getPermissions:snapshot => snapshot?.[effectiveGrant] ?? permissions,
    async getCatalogPermissions(options) {
      if (!path || !token) return permissions
      if (!local) throw new Error('disconnected')
      const state = await read(options)
      if (isRevoked(state)) reader.revoke()
      if (state.error) throw new Error('disconnected')
      return state.permissions
    },
    onRevoked(handler) {
      reader.on('revoked', handler)
      return () => reader.off('revoked', handler)
    },
    async getSnapshot(environment, options) {
      if (!local || !token) return null
      const snapshot = await reader.read(options)
      // The IPC envelope owns the generation. Never use a publisher's test clock.
      return {...snapshot, epoch:String(snapshot.epoch), sequence:snapshot.snapshotVersion, now:undefined}
    }
  })
  server.closed.then(reader.close)
}
