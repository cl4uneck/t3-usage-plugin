import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {PassThrough} from 'node:stream'
import {setImmediate as flush} from 'node:timers/promises'
import {createMcpServer, createResilientSnapshotReader} from '../daemon/mcp.js'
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

for (const [protocolVersion, framed] of [['2024-11-05', true], ['2025-03-26', false]]) {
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
