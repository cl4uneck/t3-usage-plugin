import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {PassThrough} from 'node:stream'
import {setImmediate as flush} from 'node:timers/promises'
import {createMcpServer, createResilientSnapshotReader, canUseRestFallback} from '../daemon/mcp.js'
import {createRestServer} from '../daemon/rest.js'
import {createIpcServer} from '../daemon/ipc.js'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {randomUUID} from 'node:crypto'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {buildContractFixture, invokeMcpTool, listVisibleMcpTools, toContractResponse} from '../core/projection.js'

const contract = file => JSON.parse(readFileSync(new URL('../docs/api/' + file + '.json', import.meta.url)))
const {version: packageVersion} = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const examples = contract('examples')
const {tools} = contract('mcp-tools')
const minimal = {scopes:['quota:read', 'advice:read'], allowedEnvironments:['local']}
const full = {...minimal, scopes:[...minimal.scopes, 'inventory:read', 'usage:read', 'agents:read'],
  allowHistory:true, allowAgents:true, allowedRuns:['run1']}
const core = ['get_provider_limits', 'get_reset_times', 'recommend_provider', 'check_delegation_budget']
const rpc = (method, params, id) => ({jsonrpc:'2.0', method, params, id})
const call = (id, name = core[0], args = examples[name]?.arguments) => rpc('tools/call', {name, arguments:args}, id)
function encode(message, framed) {
  const json = JSON.stringify(message)
  return Buffer.from(framed ? 'Content-Length: ' + Buffer.byteLength(json) + '\r\n\r\n' + json : json + '\n')
}

function session(t, options = {}) {
  const input = new PassThrough()
  const output = new PassThrough()
  const server = createMcpServer({input, output, getPermissions:() => minimal, getSnapshot:buildContractFixture, ...options})
  t.after(server.close)
  const received = []
  output.on('data', buffer => received.push(buffer))
  function take(framed = false) {
    const bytes = received.shift()
    assert.ok(bytes, 'missing response')
    let body = bytes.toString()
    if (framed) {
      const [header, json] = body.split('\r\n\r\n')
      assert.equal(header, 'Content-Length: ' + Buffer.byteLength(json))
      body = json
    } else {
      assert.ok(body.endsWith('\n'))
    }
    const message = JSON.parse(body)
    assert.equal(message.jsonrpc, '2.0')
    return message
  }
  function send(message, framed = false) { input.write(encode(message, framed)) }
  async function ask(message, framed = false) {
    send(message, framed)
    await flush()
    const response = take(framed)
    assert.equal(response.id, message.id)
    return response
  }
  return {input, output, server, received, send, take, ask}
}

for (const [protocolVersion, framed] of [['2024-11-05', true], ['2025-03-26', false], ['2025-11-25', false]]) {
  test('stdio negotiation, scoped discovery and all nine projections for ' + protocolVersion, async t => {
    let permissions = minimal
    const snapshot = buildContractFixture()
    const client = session(t, {getPermissions:() => permissions, getSnapshot:() => snapshot})
    const init = await client.ask(rpc('initialize', {protocolVersion, capabilities:{},
      clientInfo:{name:'client', version:'1'}}, 0), framed)
    assert.deepEqual(init.result, {protocolVersion, serverInfo:{name:'t3-usage-monitor', version:packageVersion},
      capabilities:{tools:{listChanged:true}}})
    client.send(rpc('notifications/initialized'), framed)
    const list = async id => (await client.ask(rpc('tools/list', {}, id), framed)).result.tools
    assert.deepEqual((await list(1)).map(tool => tool.name), core)
    permissions = full
    const available = await list(2)
    assert.equal(available.length, 9)
    assert.deepEqual(available, listVisibleMcpTools(full).map(name => tools.find(tool => tool.name === name)))
    for (const {name} of available) {
      const args = examples[name].arguments
      const expected = invokeMcpTool(name, args, snapshot, full)
      assert.ok(expected.ok)
      const {result} = await client.ask(call(name, name, args), framed)
      assert.equal(JSON.stringify(result.structuredContent.data), JSON.stringify(expected.data))
      assert.deepEqual(result.structuredContent, toContractResponse(expected))
      assert.deepEqual(result.content, [{type:'text', text:JSON.stringify(result.structuredContent)}])
    }
    client.input.end()
    await client.server.closed
    assert.ok(client.output.writableEnded)
    assert.equal(client.received.length, 0)
  })
}

test('fragmented UTF-8 and adjacent frames preserve byte lengths, IDs and framing', async t => {
  const client = session(t)
  const first = encode(rpc('initialize', {protocolVersion:'unsupported'}, '測定'), true)
  const split = first.indexOf('測') + 1
  client.input.write(first.subarray(0, 8))
  client.input.write(first.subarray(8, split))
  client.input.write(Buffer.concat([first.subarray(split), encode(rpc('ping', {}, 2), false)]))
  await flush()
  const init = client.take(true)
  assert.equal(init.id, '測定')
  assert.equal(init.result.protocolVersion, '2025-03-26')
  assert.equal(client.take().id, 2)
  client.input.write('bad json\n')
  assert.equal(client.take().error.code, -32700)
  assert.equal((await client.ask(call(3, 'unknown', {}))).error.code, -32602)
  assert.equal((await client.ask(rpc('tasks/create', {}, 4))).error.code, -32601)
})

test('hidden tools, environments, run bindings and per-operation rules fail before reading', async t => {
  let permissions = minimal, reads = 0
  const client = session(t, {getPermissions:() => permissions, getSnapshot() { reads++ }})
  for (const tool of tools.filter(tool => !core.includes(tool.name))) {
    assert.equal((await client.ask(call(tool.name, tool.name))).error.code, -32003)
  }
  permissions = full
  assert.equal((await client.ask(call(1, core[0], {environment:'other'}))).error.code, -32003)
  assert.equal((await client.ask(call(2, 'get_agent_usage', {environment:'local', run:'other'}))).error.code, -32003)
  permissions = {...minimal, allowedOperations:['quotas']}
  assert.equal((await client.ask(call(3, 'get_reset_times'))).error.code, -32003)
  assert.equal(reads, 0)
})

test('invalid arguments and publisher failures expose only safe tool errors', async t => {
  const client = session(t)
  const invalid = await client.ask(call(1, core[0], {environment:'local', limit:101}))
  assert.equal(invalid.result.isError, true)
  assert.match(invalid.result.content[0].text, /BAD_REQUEST/)
  const offline = session(t, {getSnapshot() { throw new Error('private diagnostic') }})
  const failed = await offline.ask(call(2))
  assert.equal(failed.result.isError, true)
  assert.doesNotMatch(JSON.stringify(failed), /private diagnostic|structuredContent/)
})

test('large pages are reduced with a valid cursor and no repeated rows', async t => {
  const snapshot = buildContractFixture()
  const group = snapshot.accounts[0].groups[0]
  group.windows = Array.from({length:100}, (_, i) => ({...group.windows[0], window:'w'.repeat(60) + i}))
  group.requiredWindows = group.windows.map(row => row.window)
  const client = session(t, {getSnapshot:() => snapshot})
  const args = {environment:'local', provider:'p1', limit:100}
  const rows = []
  do {
    const {result} = await client.ask(call(1, core[0], args))
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 64 * 1024)
    const {data, meta} = result.structuredContent
    assert.ok(data.length > 0 && data.length < 100)
    rows.push(...data.map(row => row.window))
    assert.ok(rows.length <= 100)
    args.cursor = meta.nextCursor
  } while (args.cursor)
  assert.deepEqual(rows, group.requiredWindows.slice().sort())
})

test('permissions are rechecked after async reads and revocation stops active calls', async t => {
  let permissions = full, revoke, detached = false
  const pending = Promise.withResolvers()
  const client = session(t, {getPermissions:() => permissions, getSnapshot:() => pending.promise,
    onRevoked(fn) { revoke = fn; return () => { detached = true } }})
  client.send(rpc('notifications/initialized'))
  client.send(call(1, 'get_agent_usage'))
  permissions = minimal
  pending.resolve(buildContractFixture())
  await flush()
  assert.equal(client.take().error.code, -32003)
  client.send(call(2))
  revoke()
  assert.equal(client.take().error.code, -32003)
  assert.equal(client.take().method, 'notifications/tools/list_changed')
  assert.deepEqual((await client.ask(rpc('tools/list', {}, 3))).result.tools, [])
  assert.equal((await client.ask(call(4))).error.code, -32003)
  client.input.end()
  await client.server.closed
  assert.ok(detached)
})

test('both cancellation notifications suppress late results even if the request ID is reused', async t => {
  const pending = Promise.withResolvers()
  const signals = []
  const client = session(t, {getSnapshot(environment, {signal}) {
    assert.equal(environment, 'local')
    signals.push(signal)
    return pending.promise
  }})
  client.send(call(0))
  client.send(call('0'))
  client.send(rpc('notifications/cancelled', {requestId:0}))
  client.send(rpc('$/cancelRequest', {id:'0'}))
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true])
  client.send(call(0))
  pending.resolve(buildContractFixture())
  await flush()
  assert.equal(client.received.length, 1)
  assert.ok(client.take().result.structuredContent)
})

test('oversized chunk is rejected before buffering past the frame limit', async t => {
  const client = session(t)
  client.input.write('{"jsonrpc":"2.0","method":"ping","pad":"' + 'a'.repeat(1024 * 1024) + '"}\n')
  await client.server.closed
  assert.equal(client.take().error.code, -32700)
  const split = session(t)
  split.input.write('a'.repeat(600 * 1024))
  split.input.write('b'.repeat(500 * 1024))
  await split.server.closed
  assert.equal(split.take().error.code, -32700)
})

test('EOF flushes the last JSON line and close aborts a stalled read', {timeout:1000}, async t => {
  const client = session(t)
  client.input.end(JSON.stringify(rpc('ping', {}, 42)))
  await client.server.closed
  assert.equal(client.take().id, 42)
  let aborted = false
  const stalled = session(t, {getSnapshot(_, {signal}) {
    signal.onabort = () => { aborted = true }
    return new Promise(() => {})
  }})
  stalled.send(call('stall'))
  stalled.input.destroy()
  await stalled.server.closed
  assert.ok(aborted)
  assert.equal(stalled.received.length, 0)
})

test('recovery coalesces readers and emits each snapshot once across sleep and epoch reset', async () => {
  const state = (epoch, snapshotVersion) => ({epoch, publisherStatus:'connected', snapshot:{snapshotVersion}})
  const queue = [state(3, 10), {...state(3, 10), publisherStatus:'disconnected'}, null, state(3, 10),
    state(3, 11), state(4, 1), state(4, 1), state(3, 12), state(4, 0)]
  const reader = createResilientSnapshotReader({fetchSnapshot:() => queue.shift(), maxBackoffMs:5})
  const updates = []
  reader.on('snapshot', snapshot => updates.push(snapshot))
  const first = await reader.read()
  assert.deepEqual(await Promise.all([reader.read(), reader.read()]), [first, first])
  for (let i = 0; i < 3; i++) await reader.read()
  await assert.rejects(reader.read(), /stale_snapshot/)
  await assert.rejects(reader.read(), /stale_snapshot/)
  assert.deepEqual(updates, [{epoch:3, snapshotVersion:10}, {epoch:3, snapshotVersion:11}, {epoch:4, snapshotVersion:1}])
  reader.close()
})

test('a missing publisher has five bounded retry delays and no background loop', {timeout:1500}, async () => {
  let calls = 0
  const reader = createResilientSnapshotReader({maxBackoffMs:12, fetchSnapshot() {
    calls++
    throw new Error('disconnected')
  }})
  const start = performance.now()
  await assert.rejects(reader.read(), /disconnected/)
  assert.ok(performance.now() - start >= 45)
  assert.equal(calls, 6)
  reader.close()
})

test('revocation is terminal during retry, in flight, and on IPC authorization failure', {timeout:1000}, async () => {
  for (const source of [null, new Promise(() => {}), {revoked:true}, {error:'unauthorized'}]) {
    let calls = 0, events = 0
    const reader = createResilientSnapshotReader({fetchSnapshot() { calls++; return source }})
    reader.on('revoked', () => events++)
    const result = assert.rejects(reader.read(), /revoked|aborted/i)
    await flush()
    if (!source || source instanceof Promise) reader.revoke()
    await result
    await assert.rejects(reader.read(), /revoked/)
    assert.equal(events, 1)
    assert.equal(calls, 1)
  }
})

for (const protocolVersion of ['2025-11-25', '2026-07-28']) {
  test('initialize negotiates the requested revision ' + protocolVersion, async t => {
    const client = session(t)
    const init = await client.ask(rpc('initialize', {protocolVersion, capabilities:{},
      clientInfo:{name:'client', version:'1'}}, 1))
    assert.deepEqual(init.result, {protocolVersion, serverInfo:{name:'t3-usage-monitor', version:packageVersion},
      capabilities:{tools:{listChanged:true}}})
  })
}

test('initialize falls back to a supported revision for unknown or missing revisions', async t => {
  const supported = ['2024-11-05', '2025-03-26', '2025-11-25', '2026-07-28']
  const client = session(t)
  for (const [id, params] of [[1, {protocolVersion:'2099-01-01'}], [2, {protocolVersion:'unsupported'}], [3, {}]]) {
    const {result} = await client.ask(rpc('initialize', params, id))
    assert.ok(supported.includes(result.protocolVersion))
    assert.equal(result.protocolVersion, '2025-03-26')
  }
})

const versionKey = 'io.modelcontextprotocol/protocolVersion'
const serverInfoKey = 'io.modelcontextprotocol/serverInfo'
const revisions = ['2024-11-05', '2025-03-26', '2025-11-25', '2026-07-28']
const serverInfo = {name:'t3-usage-monitor', version:packageVersion}
const modernMeta = (version = '2026-07-28') => ({[versionKey]:version,
  'io.modelcontextprotocol/clientInfo':{name:'client', version:'1'}, 'io.modelcontextprotocol/clientCapabilities':{}})

test('server/discover returns the 2026-07-28 schema without secrets or a snapshot read', async t => {
  let reads = 0
  const client = session(t, {getSnapshot() { reads++ }})
  const {result} = await client.ask(rpc('server/discover', {}, 1))
  assert.deepEqual(result, {resultType:'complete', supportedVersions:revisions,
    capabilities:{tools:{}}, ttlMs:300000, cacheScope:'public', _meta:{[serverInfoKey]:serverInfo}})
  assert.ok(Number.isSafeInteger(result.ttlMs) && result.ttlMs > 0)
  assert.equal(reads, 0)
  assert.doesNotMatch(JSON.stringify(result), /token|secret|password|path/i)
  assert.deepEqual((await client.ask(rpc('server/discover', {_meta:{}}, 2))).result, result)
  assert.deepEqual((await client.ask(rpc('server/discover', {_meta:modernMeta()}, 3))).result, result)
  assert.equal(reads, 0)
})

test('per-request 2026-07-28 tools/list and tools/call succeed with spec metadata', async t => {
  const snapshot = buildContractFixture()
  let reads = 0
  const client = session(t, {getSnapshot() { reads++; return snapshot }})
  const listed = await client.ask(rpc('tools/list', {_meta:modernMeta()}, 1))
  assert.deepEqual(listed.result.tools.map(tool => tool.name), core)
  assert.equal(listed.result.resultType, 'complete')
  assert.equal(listed.result.ttlMs, 0)
  assert.equal(listed.result.cacheScope, 'private')
  assert.deepEqual(listed.result._meta, {[serverInfoKey]:serverInfo})
  assert.equal(reads, 0)
  const args = examples[core[0]].arguments
  const expected = invokeMcpTool(core[0], args, snapshot, minimal)
  const {result} = await client.ask(rpc('tools/call', {name:core[0], arguments:args, _meta:modernMeta()}, 2))
  assert.equal(reads, 1)
  assert.equal(result.resultType, 'complete')
  assert.deepEqual(result._meta, {[serverInfoKey]:serverInfo})
  assert.deepEqual(result.structuredContent, toContractResponse(expected))
  assert.deepEqual((await client.ask(rpc('ping', {_meta:modernMeta()}, 3))).result,
    {resultType:'complete', _meta:{[serverInfoKey]:serverInfo}})
  // Legacy requests are unchanged.
  const legacy = await client.ask(rpc('tools/list', {}, 4))
  assert.deepEqual(Object.keys(legacy.result), ['tools'])
})

test('unsupported per-request revisions return -32022 before any snapshot read', async t => {
  let reads = 0, permissionReads = 0
  const client = session(t, {getSnapshot() { reads++ }, getPermissions() { permissionReads++; return minimal }})
  const requests = [
    ['tools/call', {name:core[0], arguments:examples[core[0]].arguments}], ['tools/list', {}],
    ['server/discover', {}], ['ping', {}], ['unknown/method', {}]
  ]
  let id = 0
  for (const requested of ['2099-01-01', '1900-01-01', '2026-07-29', '']) {
    for (const [method, params] of requests) {
      const response = await client.ask(rpc(method, {...params, _meta:modernMeta(requested)}, ++id))
      assert.deepEqual(response.error, {code:-32022, message:'Unsupported protocol version',
        data:{supported:revisions, requested}}, method)
      assert.equal(response.result, undefined)
    }
  }
  const long = (await client.ask(rpc('tools/list', {_meta:{[versionKey]:'9'.repeat(500)}}, ++id))).error
  assert.equal(long.code, -32022)
  assert.equal(long.data.requested.length, 64)
  for (const bad of [20260728, null, {}, ['2026-07-28']]) {
    const response = await client.ask(rpc('tools/list', {_meta:{[versionKey]:bad}}, ++id))
    assert.equal(response.error.code, -32602)
  }
  assert.equal((await client.ask(rpc('tools/list', {_meta:'2026-07-28'}, ++id))).error.code, -32602)
  assert.equal(reads, 0)
  assert.equal(permissionReads, 0)
})

test('per-request legacy revisions in _meta keep legacy result shapes', async t => {
  const client = session(t)
  for (const [i, version] of ['2024-11-05', '2025-03-26', '2025-11-25'].entries()) {
    const {result} = await client.ask(rpc('tools/list', {_meta:modernMeta(version)}, i + 1))
    assert.deepEqual(Object.keys(result), ['tools'])
  }
})

test('2026-07-28 requests need object clientCapabilities before any read', async t => {
  let reads = 0, permissionReads = 0
  const client = session(t, {getSnapshot() { reads++ }, getPermissions() { permissionReads++; return minimal }})
  let id = 0
  for (const caps of [undefined, null, [], false, 'x', 1]) {
    const meta = {...modernMeta()}
    if (caps === undefined) delete meta['io.modelcontextprotocol/clientCapabilities']
    else meta['io.modelcontextprotocol/clientCapabilities'] = caps
    for (const [method, params] of [['server/discover', {}], ['tools/list', {}], ['tools/call', {name:core[0], arguments:examples[core[0]].arguments}], ['ping', {}]]) {
      const response = await client.ask(rpc(method, {...params, _meta:meta}, ++id))
      assert.equal(response.error.code, -32602)
      assert.equal(response.error.message, 'Invalid params')
    }
  }
  assert.equal(reads, 0)
  assert.equal(permissionReads, 0)
})

test('rejected snapshot on 2026-07-28 tools/call keeps modern formatting', async t => {
  const client = session(t, {getSnapshot() { return Promise.reject(new Error('private diagnostic')) }})
  const {result} = await client.ask(rpc('tools/call', {name:core[0], arguments:examples[core[0]].arguments, _meta:modernMeta()}, 1))
  assert.equal(result.isError, true)
  assert.equal(result.resultType, 'complete')
  assert.deepEqual(result._meta['io.modelcontextprotocol/serverInfo'], serverInfo)
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic/)
})

test('REST fallback requires two verified live grants with identical rights and epoch', () => {
  const grant = {verified:true, permissions:full, epoch:'g1'}
  assert.equal(canUseRestFallback(), false)
  assert.equal(canUseRestFallback(grant, structuredClone(grant)), true)
  for (const change of [{verified:false}, {epoch:undefined}, {epoch:'g2'}, {revoked:true}, {expiresAt:0},
    {permissions:minimal}, {permissions:{...full, allowedRuns:[]}}, {permissions:{...full, allowedEnvironments:['other']}}])
    assert.equal(canUseRestFallback(grant, {...grant, ...change}), false)
})

test('all pages of REST and MCP agree on one generation despite the MCP size limit', async t => {
  const state = buildContractFixture()
  const group = state.accounts[0].groups[0]
  group.windows = Array.from({length:100}, (_, i) => ({...group.windows[0], window:'w'.repeat(60) + i}))
  group.requiredWindows = group.windows.map(win => win.window)
  const rest = createRestServer({getSnapshot:() => state})
  t.after(() => rest.close())
  const {url} = await rest.start()
  const token = rest.issueToken({id:'agent', permissions:full})
  const client = session(t, {getPermissions:() => full, getSnapshot:() => state})
  const routes = [
    ['quotas', core[0], 102], ['resets', core[1], 102], ['forecast', 'predict_quota_exhaustion', 102],
    ['providers', 'list_providers', 2], ['accounts', 'list_available_accounts', 2],
    ['usage', 'get_usage_summary', 2, {range:'24h'}], ['agents', 'get_agent_usage', 2, {run:'run1'}],
  ]
  for (const [route, name, expectedCount, filters] of routes) {
    const read = async transport => {
      const args = {environment:'local', ...filters, limit:expectedCount === 2 ? 1 : transport === 'rest' ? 35 : 100}
      const rows = []
      let pages = 0
      do {
        const response = transport === 'rest' ?
          await (await fetch(url + '/' + route + '?' + new URLSearchParams(args), {headers:{Authorization:'Bearer ' + token}})).json() :
          (await client.ask(call(1, name, args))).result.structuredContent
        assert.deepEqual([response.meta.epoch, response.meta.sequence], [state.epoch, state.sequence])
        rows.push(...response.data)
        args.cursor = response.meta.nextCursor
        assert.ok(++pages <= expectedCount)
      } while (args.cursor)
      assert.ok(pages >= 2)
      return rows
    }
    const all = await read('rest')
    assert.equal(all.length, expectedCount)
    assert.equal(new Set(all.map(row => JSON.stringify(row))).size, expectedCount)
    assert.deepEqual(await read('mcp'), all)
  }
})

test('standalone stdio discovery and direct calls obey live IPC grants despite broader environment variables',
  {timeout:8000}, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-'))
    const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\monitor-' + randomUUID() : join(dir, 'm.sock')
    const token = randomUUID()
    const grants = new Map([[token, {...minimal, allowedOperations:['quotas']}]])
    const ipc = createIpcServer({socketPath, readerGrants:grants})
    await ipc.start()
    const state = buildContractFixture()
    ipc.setAuthoritativeSnapshot({...state, expiresAt:new Date(Date.now() + 60_000).toISOString()})
    const child = spawn(process.execPath, [resolve('daemon/mcp.js')], {windowsHide:true,
      env:{T3_UM_READ_TOKEN:token, T3_UM_IPC_PATH:socketPath, T3_UM_SCOPES:'quotas,resets,providers,agents,forecast',
        T3_UM_ALLOW_HISTORY:'1', T3_UM_ALLOWED_RUNS:'run1', T3_UM_ENVIRONMENTS:'local,remote'}})
    t.after(async () => {
      child.kill()
      await ipc.close()
      await rm(dir, {recursive:true, force:true})
    })
    const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
    async function ask(frame) {
      child.stdin.write(encode(frame, false))
      const {value} = await lines.next()
      assert.ok(!value.includes(token))
      const message = JSON.parse(value)
      assert.equal(message.id, frame.id)
      return message
    }
    assert.deepEqual((await ask(rpc('tools/list', {}, 1))).result.tools.map(t => t.name), [core[0]])
    assert.equal((await ask(call(2, core[1]))).error.code, -32003)
    assert.equal((await ask(call(3, 'list_providers'))).error.code, -32003)
    assert.equal((await ask(call(4, core[0], {environment:'remote'}))).error.code, -32003)
    assert.equal((await ask(call(5, core[0], {environment:'local'}))).result.structuredContent.meta.sequence, 42)
    grants.set(token, {...minimal, allowedTools:[core[1]]})
    assert.deepEqual((await ask(rpc('tools/list', {}, 6))).result.tools.map(t => t.name), [core[1]])
    assert.equal((await ask(call(7, core[0]))).error.code, -32003)
    child.stdin.end()
    assert.equal((await lines.next()).done, true)
  })

test('standalone MCP accepts legacy IPC and independently enforces hello and sync restrictions',
  {timeout:8000}, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-compat-'))
    const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\monitor-' + randomUUID() : join(dir, 'm.sock')
    const snapshot = {...buildContractFixture(), expiresAt:new Date(Date.now() + 60_000).toISOString()}
    let hello, sync
    const ipc = createServer(socket => {
      const input = createInterface({input:socket})
      input.on('line', line => {
        const message = JSON.parse(line)
        const state = message.type === 'auth' ? {epoch:'e1', permissions:hello} :
          {epoch:'e1', publisherStatus:'connected', snapshot, permissions:sync}
        socket.write(JSON.stringify(state) + '\n')
      })
    })
    ipc.listen(socketPath)
    await once(ipc, 'listening')
    const child = spawn(process.execPath, [resolve('daemon/mcp.js')], {windowsHide:true,
      env:{T3_UM_READ_TOKEN:randomUUID(), T3_UM_IPC_PATH:socketPath, T3_UM_SCOPES:'quotas,resets'}})
    t.after(async () => {
      child.kill()
      await new Promise(resolve => ipc.close(resolve))
      await rm(dir, {recursive:true, force:true})
    })
    const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
    async function ask(frame) {
      child.stdin.write(encode(frame, false))
      return JSON.parse((await lines.next()).value)
    }
    const list = async () => (await ask(rpc('tools/list', {}, 1))).result.tools.map(tool => tool.name)
    assert.deepEqual(await list(), core.slice(0, 2))
    assert.equal((await ask(call(2))).result.structuredContent.meta.sequence, 42)
    hello = {...minimal, allowedOperations:['resets']}
    assert.deepEqual(await list(), [core[1]])
    assert.equal((await ask(call(3))).error.code, -32003)
    sync = {...minimal, allowedOperations:['quotas']}
    assert.deepEqual(await list(), [])
    assert.equal((await ask(call(4, core[1]))).error.code, -32003)
    hello = undefined
    assert.deepEqual(await list(), [core[0]])
    assert.equal((await ask(call(5, core[1]))).error.code, -32003)
    child.stdin.end()
  })
