import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync, rmdirSync} from 'node:fs'
import {Server} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {PassThrough, Readable} from 'node:stream'
import {buildContractFixture} from '../core/projection.js'
import {createCompanionDaemon} from '../daemon/index.js'
import {createIpcClient} from '../daemon/ipc.js'

const permissions = {
  allowedEnvironments:['local'], allowedRuns:['run1'], allowHistory:true, allowAgents:true, allowSnapshot:true,
  scopes:['quota:read', 'advice:read', 'usage:read', 'agents:read', 'display:read'],
}
const target = {provider:'p1', account:'a1', group:'gemini'}
const advice = {role:'worker', complexity:'medium'}
const operations = [
  ['quotas', 'get_provider_limits', {}],
  ['resets', 'get_reset_times', {}],
  ['recommendations', 'recommend_provider', advice],
  ['budget', 'check_delegation_budget', {...advice, ...target}],
  ['usage', 'get_usage_summary', {range:'24h'}],
  ['agents', 'get_agent_usage', {run:'run1'}],
]

function reading(version, remaining) {
  const snapshot = buildContractFixture()
  const account = snapshot.accounts[0]
  account.email = 'private@example.invalid'
  account.name = 'Private account'
  account.groups[0].windows[1].remaining = 65
  const window = account.groups[0].windows[0]
  window.remaining = remaining
  window.checkedAt = new Date(snapshot.now + version * 1000).toISOString()
  snapshot.snapshotVersion = snapshot.sequence = version
  return snapshot
}

const now = () => Date.parse('2026-12-17T09:00:10Z')
const request = (url, token) => fetch(url, {
  headers:token ? {Authorization:'Bearer ' + token} : {}, signal:AbortSignal.timeout(5000),
})
async function json(url, token) {
  const response = await request(url, token)
  assert.equal(response.status, 200, url)
  return response.json()
}
async function stream(url, token) {
  const response = await request(url, token)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const lines = createInterface({input:Readable.fromWeb(response.body)})
  const iterator = lines[Symbol.asyncIterator]()
  return async () => {
    for (;;) {
      const {value, done} = await iterator.next()
      if (done) return null
      if (value.startsWith('data: ')) return JSON.parse(value.slice(6))
    }
  }
}

async function pair(daemon, url) {
  assert.equal((await request(url + '/lan/snapshot')).status, 401)
  const {code} = daemon.lan.beginPairing()
  const response = await fetch(url + '/lan/pair/request', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({code, deviceName:'Phone'}),
  })
  assert.equal(response.status, 202)
  const {requestId} = await response.json()
  const status = url + '/lan/pair/status?requestId=' + requestId
  assert.deepEqual(await json(status), {status:'pending'})
  assert.equal((await request(url + '/lan/snapshot', requestId)).status, 401)
  const aliasScope = [{environment:'local', ...target, alias:'Desk'}]
  const approval = daemon.lan.approvePairing(requestId, {aliasScope})
  const grant = await json(status)
  assert.equal(grant.deviceId, approval.deviceId)
  assert.equal(grant.status, 'approved')
  return grant.token
}

test('the default daemon opens no listeners or background sources', async t => {
  const listen = t.mock.method(Server.prototype, 'listen')
  const daemon = createCompanionDaemon()
  t.after(daemon.stop)
  assert.deepEqual(await daemon.start(), {})
  assert.equal(listen.mock.callCount(), 0)
  for (const key of ['ipc', 'rest', 'obs', 'lan', 'collector']) assert.equal(daemon[key], null)
})

test('IPC fans out one snapshot to REST, stdio, alerts and scoped displays, then revokes all',
  {timeout:15_000}, async t => {
    const dir = process.platform === 'win32' ? null : mkdtempSync(join(tmpdir(), 'um-'))
    const socketPath = dir ? join(dir, 'ipc.sock') : '\\\\.\\pipe\\um-' + randomUUID()
    const ipc = {socketPath, publishToken:randomUUID(), readToken:randomUUID()}
    const sent = []
    const daemon = createCompanionDaemon({
      enableIpc:true, ipc, enableRest:true, rest:{port:0}, enableObs:true, obs:{port:0, intervalMs:60_000},
      enableLan:true, lan:{port:0, trustedTunnel:true}, now,
      enableSystemNotify:true, notifier:{sender:message => sent.push(message)},
    })
    const publisher = createIpcClient({socketPath, role:'publisher', token:ipc.publishToken})
    const reader = createIpcClient({socketPath, token:ipc.readToken})
    t.after(async () => {
      publisher.close()
      reader.close()
      await daemon.stop()
      if (dir) rmdirSync(dir)
    })
    const {rest, obs, lan} = await daemon.start()
    for (const url of [rest, obs, lan]) assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/)
    const {epoch} = await publisher.connect()
    await reader.connect()
    await reader.subscribe()
    await publisher.publish(reading(1, 80))
    const token = daemon.rest.issueToken({id:'test', permissions})
    const widget = daemon.obs.createSession().token
    const phone = await pair(daemon, lan)
    const events = rest + '/events?environment=local'
    const restStream = await stream(events, token)
    const obsStream = await stream(obs + '/obs/events', widget)
    const lanStream = await stream(lan + '/lan/events', phone)
    assert.deepEqual(await restStream(), {epoch:String(epoch), sequence:1, kind:'changed'})
    const initial = await obsStream()
    assert.deepEqual(initial, await json(obs + '/obs/snapshot', widget))
    assert.equal(initial.providers.find(row => row.driver === 'antigravity').remainingPercent, 65)
    assert.equal((await lanStream()).rows[0].remainingPercent, 80)
    assert.equal(sent.length, 0)

    const changed = reading(2, 15)
    await publisher.publish(changed)
    assert.deepEqual(await restStream(), {epoch:String(epoch), sequence:2, kind:'changed'})
    const anonymous = await json(obs + '/obs/snapshot', widget)
    assert.deepEqual(await obsStream(), anonymous)
    assert.equal(anonymous.providers.find(row => row.driver === 'antigravity').remainingPercent, 15)
    assert.doesNotMatch(JSON.stringify(anonymous), /@|Private account|Studio|Lab|"a[12]"/)
    const paired = await json(lan + '/lan/snapshot', phone)
    assert.deepEqual(await lanStream(), paired)
    assert.deepEqual(paired.rows.map(row => [row.alias, row.remainingPercent]), [['Desk', 15], ['Desk', 65]])
    assert.equal(sent.length, 1)
    assert.match(sent[0].body, /15%/)
    assert.equal(daemon.getAlertState().log[0].status, 'delivered')

    const input = new PassThrough()
    const output = new PassThrough()
    const bridge = daemon.createMcpBridge({input, output, permissions})
    for (const [id, [path, name, params]] of operations.entries()) {
      const args = {environment:'local', ...params}
      const http = await json(rest + '/' + path + '?' + new URLSearchParams(args), token)
      const reply = once(output, 'data')
      input.write(JSON.stringify({jsonrpc:'2.0', id, method:'tools/call', params:{name, arguments:args}}) + '\n')
      const rpc = JSON.parse((await reply)[0])
      assert.equal(rpc.id, id)
      assert.ok(Array.isArray(http.data) ? http.data.length : http.data.verdict, path)
      assert.equal(JSON.stringify(rpc.result.structuredContent.data), JSON.stringify(http.data), path)
      assert.deepEqual(rpc.result.structuredContent.meta, http.meta)
    }
    await publisher.publish({...changed, sequence:3, snapshotVersion:3})
    assert.equal((await restStream()).sequence, 3)
    assert.deepEqual(await obsStream(), anonymous)
    assert.deepEqual(await lanStream(), paired)
    assert.equal(sent.length, 1)
    assert.equal(daemon.getAlertState().log.length, 1)

    const closed = [once(publisher, 'close'), once(reader, 'close'), bridge.closed]
    const rotated = await daemon.revokeAllAccess()
    await Promise.all(closed)
    assert.equal(output.writableEnded, true)
    assert.deepEqual(await Promise.all([restStream(), obsStream(), lanStream()]), [null, null, null])
    assert.equal(daemon.getSnapshot(), null)
    assert.equal(daemon.ipc.getState().snapshot, null)
    assert.deepEqual(daemon.getAlertState().log, [])
    for (const [role, secret] of [['publisher', ipc.publishToken], ['reader', ipc.readToken]])
      await assert.rejects(createIpcClient({socketPath, role, token:secret}).connect(), /unauthorized/)
    for (const [url, secret] of [[events, token], [rest + '/quotas?environment=local', token],
      [obs + '/obs/snapshot', widget], [obs + '/obs/events', widget],
      [lan + '/lan/snapshot', phone], [lan + '/lan/events', phone]])
      assert.equal((await request(url, secret)).status, 401, url)
    await daemon.stop()
    assert.equal(daemon.rest.address(), null)
    assert.equal(daemon.obs.address(), null)
    assert.equal(daemon.lan.enabled, false)
    await daemon.start()
    const restarted = createIpcClient({socketPath, token:rotated.readToken})
    t.after(restarted.close)
    await restarted.connect()
    assert.equal((await restarted.read()).snapshot, null)
    restarted.close()
  })

test('stop and start preserve IPC tokens until revokeAllAccess invalidates access',
  {timeout:15_000}, async t => {
    const dir = process.platform === 'win32' ? null : mkdtempSync(join(tmpdir(), 'um-'))
    const socketPath = dir ? join(dir, 'ipc.sock') : '\\\\.\\pipe\\um-' + randomUUID()
    const ipc = {socketPath, publishToken:randomUUID(), readToken:randomUUID()}
    const daemon = createCompanionDaemon({
      enableIpc:true, ipc, enableRest:true, rest:{port:0}, enableObs:true, obs:{port:0, intervalMs:60_000},
      enableLan:true, lan:{port:0, trustedTunnel:true}, now,
    })
    const clients = []
    t.after(async () => {
      for (const client of clients) client.close()
      await daemon.stop()
      if (dir) rmdirSync(dir)
    })

    await daemon.start()
    const pub1 = createIpcClient({socketPath, role:'publisher', token:ipc.publishToken})
    const read1 = createIpcClient({socketPath, token:ipc.readToken})
    clients.push(pub1, read1)
    const first = await pub1.connect()
    await read1.connect()
    await pub1.publish(reading(1, 80))
    assert.equal((await read1.read()).snapshot.snapshotVersion, 1)

    const closed = [once(pub1, 'close'), once(read1, 'close')]
    await daemon.stop()
    await Promise.all(closed)
    assert.equal(daemon.getSnapshot(), null)
    assert.equal(daemon.ipc.getState().snapshot, null)

    const {rest, obs, lan} = await daemon.start()
    const pub2 = createIpcClient({socketPath, role:'publisher', token:ipc.publishToken})
    const read2 = createIpcClient({socketPath, token:ipc.readToken})
    clients.push(pub2, read2)
    const second = await pub2.connect()
    await read2.connect()
    assert.ok(second.epoch > first.epoch)
    await pub2.publish(reading(2, 60))
    assert.equal((await read2.read()).snapshot.snapshotVersion, 2)
    assert.equal(daemon.getSnapshot().snapshotVersion, 2)

    const token = daemon.rest.issueToken({id:'restart-test', permissions})
    const widget = daemon.obs.createSession().token
    const phone = await pair(daemon, lan)
    assert.equal((await request(rest + '/quotas?environment=local', token)).status, 200)
    assert.equal((await request(obs + '/obs/snapshot', widget)).status, 200)
    assert.equal((await request(lan + '/lan/snapshot', phone)).status, 200)

    const revoked = [once(pub2, 'close'), once(read2, 'close')]
    const rotated = await daemon.revokeAllAccess()
    await Promise.all(revoked)
    assert.notEqual(rotated.publishToken, ipc.publishToken)
    assert.notEqual(rotated.readToken, ipc.readToken)
    assert.equal(daemon.getSnapshot(), null)
    assert.equal(daemon.ipc.getState().snapshot, null)

    for (const [role, secret] of [['publisher', ipc.publishToken], ['reader', ipc.readToken]])
      await assert.rejects(createIpcClient({socketPath, role, token:secret}).connect(), /unauthorized/)
    for (const [url, secret] of [[rest + '/quotas?environment=local', token],
      [obs + '/obs/snapshot', widget], [lan + '/lan/snapshot', phone]])
      assert.equal((await request(url, secret)).status, 401, url)

    const pub3 = createIpcClient({socketPath, role:'publisher', token:rotated.publishToken})
    const read3 = createIpcClient({socketPath, token:rotated.readToken})
    clients.push(pub3, read3)
    await pub3.connect()
    await read3.connect()
    assert.equal((await read3.read()).snapshot, null)
  })

test('quiet hours and missing host consent both prevent system delivery', async t => {
  const local = new Date(now()).getHours()
  const hour = shift => String((local + shift + 24) % 24).padStart(2, '0') + ':00'
  for (const quiet of [true, false]) {
    const sent = []
    const daemon = createCompanionDaemon({now, enableSystemNotify:quiet,
      notifier:{sender:message => sent.push(message)},
      alertConfig:{systemNotify:true, quietHours:{enabled:quiet, start:hour(-1), end:hour(1)}}})
    t.after(daemon.stop)
    await daemon.start()
    daemon.publishSnapshot(reading(1, 80))
    daemon.publishSnapshot(reading(2, 15))
    assert.equal(daemon.getAlertState().log[0].status, quiet ? 'suppressed-quiet' : 'recorded')
    await daemon.stop()
    assert.deepEqual(sent, [])
  }
})

test('collector publishes a normalized reading and shutdown rolls back partial starts', async t => {
  const daemon = createCompanionDaemon({enableCollector:true, now,
    collector:{sources:[{id:'local', collect:() => reading(1, 80)}]}})
  t.after(daemon.stop)
  await daemon.start()
  await daemon.collector.triggerOnce()
  assert.equal(daemon.getSnapshot().environment, 'local')
  await daemon.stop()
  const broken = createCompanionDaemon({enableRest:true, enableObs:true, enableLan:true})
  t.after(broken.stop)
  await assert.rejects(broken.start(), /TLS/)
  assert.equal(broken.rest.address(), null)
  assert.equal(broken.obs.address(), null)
})
