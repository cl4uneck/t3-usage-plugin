import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createConnection} from 'node:net'
import {randomUUID} from 'node:crypto'
import {mkdtempSync, rmdirSync, statSync, writeFileSync, rmSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createIpcServer, createIpcClient} from '../daemon/ipc.js'
import {createNotifier} from '../daemon/notify.js'
import {createCollector, createJsonFileSource} from '../daemon/collector.js'
import {buildContractFixture} from '../core/projection.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const sample = {snapshotVersion: 1, sources: [{id: 'a', remaining: 0, label: '測定'}]}

async function fixture(t, options) {
  const dir = process.platform === 'win32' ? null : mkdtempSync(join(tmpdir(), 't3-ipc-'))
  const socketPath = dir ? join(dir, 'ipc.sock') : '\\\\.\\pipe\\t3-usage-monitor-' + randomUUID()
  const publishToken = randomUUID()
  const readToken = randomUUID()
  const server = createIpcServer({socketPath, publishToken, readToken, ...options})
  t.after(async () => {
    await server.close()
    if (dir) rmdirSync(dir)
  })
  await server.start()
  if (dir) {
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    assert.equal(statSync(socketPath).mode & 0o777, 0o600)
  }
  async function connect(role = 'reader', overrides) {
    const token = role === 'reader' ? readToken : publishToken
    const client = createIpcClient({socketPath, role, token, ...overrides})
    await client.connect()
    return client
  }
  return {server, connect, socketPath, publishToken, readToken}
}

test('IPC authenticates each role separately and reads a versioned snapshot', async t => {
  const {connect, publishToken, readToken} = await fixture(t)
  assert.throws(() => createIpcServer({publishToken, readToken: publishToken}), /distinct/)
  await assert.rejects(connect('reader', {token: 'wrong'}), /unauthorized/)
  await assert.rejects(connect('publisher', {token: readToken}), /unauthorized/)
  await assert.rejects(connect('reader', {token: publishToken}), /unauthorized/)
  const reader = await connect()
  const publisher = await connect('publisher', {epoch: 2})
  assert.equal((await reader.subscribe()).needsFullSync, true)
  await assert.rejects(reader.publish(sample), /forbidden/)
  await assert.rejects(publisher.read(), /forbidden/)
  await assert.rejects(publisher.publish({}), /invalid_snapshot/)
  const changed = once(reader, 'changed')
  await publisher.publish(sample)
  await changed
  const state = await reader.read()
  assert.deepEqual(state.snapshot, sample)
  assert.equal(state.epoch, 2)
  assert.equal(state.needsFullSync, false)
  await assert.rejects(publisher.publish(sample), /stale_snapshot/)
  await assert.rejects(publisher.publish({...sample, snapshotVersion: 2}, {epoch: 1}), /stale_epoch/)
  assert.deepEqual((await reader.read()).snapshot, sample)
})

test('IPC resets on epoch change and replaces only with a newer publisher', async t => {
  const {connect} = await fixture(t)
  const reader = await connect()
  const first = await connect('publisher', {epoch: 5})
  await first.publish(sample)
  await assert.rejects(connect('publisher', {epoch: 4}), /stale_epoch/)
  await assert.rejects(connect('publisher', {epoch: 5}), /stale_epoch/)
  assert.deepEqual((await reader.read()).snapshot, sample)
  await assert.rejects(first.publish(sample, {epoch: 6, full: false}), /full_sync_required/)
  assert.equal((await reader.read()).epoch, 5)
  assert.deepEqual((await reader.read()).snapshot, sample)
  await assert.rejects(first.publish({}, {epoch: 6}), /invalid_snapshot/)
  assert.equal((await reader.read()).epoch, 5)
  assert.deepEqual((await reader.read()).snapshot, sample)
  await assert.rejects(first.publish({...sample, data: 'x'.repeat(2 * 1024 * 1024)}, {epoch: 6}), /frame_too_large/)
  assert.equal((await reader.read()).epoch, 5)
  assert.deepEqual((await reader.read()).snapshot, sample)
  await first.publish(sample, {epoch: 6})
  await assert.rejects(first.publish(sample, {epoch: 5}), /stale_epoch/)
  const replaced = once(first, 'close')
  const second = await connect('publisher')
  await replaced
  await assert.rejects(first.publish(sample), /disconnected/)
  const state = await reader.read()
  assert.equal(state.epoch, 7)
  assert.equal(state.snapshot, null)
  assert.equal(state.lastSnapshotAt, null)
  await assert.rejects(second.publish(sample, {full: false}), /full_sync_required/)
  await second.publish(sample)
  assert.deepEqual((await reader.read()).snapshot, sample)
})

test('IPC heartbeat keeps the publisher alive without refreshing its measurements', {timeout: 5000}, async t => {
  const {connect} = await fixture(t, {timeoutMs: 200})
  const reader = await connect()
  const active = await connect('publisher', {heartbeatMs: 20})
  await active.publish(sample)
  const before = await reader.read()
  await delay(320)
  const after = await reader.read()
  assert.equal(after.publisherStatus, 'connected')
  assert.equal(after.lastSnapshotAt, before.lastSnapshotAt)
  assert.ok(after.lastContactAt > before.lastContactAt)
  const silent = await connect('publisher', {heartbeatMs: 0})
  await silent.publish(sample)
  const published = await reader.read()
  await once(silent, 'close')
  const expired = await reader.read()
  assert.equal(expired.publisherStatus, 'disconnected')
  assert.equal(expired.lastSnapshotAt, published.lastSnapshotAt)
  assert.deepEqual(expired.snapshot, sample)
})

test('IPC revocation destroys existing sessions and invalidates both credentials', async t => {
  const {server, connect} = await fixture(t)
  const reader = await connect()
  const publisher = await connect('publisher')
  await publisher.publish(sample)
  await reader.subscribe()
  const closed = Promise.all([once(reader, 'close'), once(publisher, 'close'), once(server, 'revoked')])
  const fresh = server.revokeAccess()
  assert.equal(server.getState().snapshot, null)
  await closed
  await assert.rejects(publisher.publish(sample), /disconnected/)
  await assert.rejects(connect('publisher'), /unauthorized/)
  await assert.rejects(connect('reader'), /unauthorized/)
  const replacement = await connect('publisher', {token: fresh.publishToken})
  await replacement.publish(sample)
  const next = server.revokeAccess({clearSnapshot: false})
  const authorized = await connect('reader', {token: next.readToken})
  assert.deepEqual((await authorized.read()).snapshot, sample)
  assert.equal((await authorized.read()).publisherStatus, 'disconnected')
})

test('IPC bounds fragmented frames before a newline and survives malformed JSON', {timeout: 5000}, async t => {
  const {connect, socketPath} = await fixture(t, {maxFrameBytes: 512})
  for (const parts of [['{', ' '.repeat(512)], ['}{\n']]) {
    const raw = createConnection({path: socketPath})
    await once(raw, 'connect')
    const closed = new Promise(resolve => raw.once('close', resolve))
    raw.on('error', () => {})
    for (const part of parts) raw.write(part)
    await closed
  }
  const reader = await connect()
  assert.equal((await reader.read()).snapshot, null)
  const publisher = await connect('publisher')
  await assert.rejects(publisher.publish({...sample, data: 'x'.repeat(300)}), /frame_too_large/)
  assert.equal((await reader.read()).snapshot, null)
  await publisher.publish(sample)
  assert.deepEqual((await reader.read()).snapshot, sample)
})

test('notifications require consent and a denial blocks queued and future attempts', async () => {
  let calls = 0
  const notifier = createNotifier({sender() {
    calls++
    return {delivered: false, reason: 'denied'}
  }})
  const message = {title: 'Usage', body: 'Low'}
  assert.deepEqual(await notifier.send(message), {delivered: false, reason: 'disabled', deliveryMode:'none'})
  assert.equal(calls, 0)
  notifier.setEnabled(true)
  const results = await Promise.all([notifier.send(message), notifier.send(message)])
  assert.equal(notifier.permissionState, 'denied')
  assert.deepEqual(results.map(result => result.reason), ['denied', 'denied'])
  assert.equal((await notifier.send(message)).reason, 'denied')
  assert.equal(calls, 1)
})

test('scheduled notifications cancel by account and on disable', async () => {
  const sent = []
  const notifier = createNotifier({enabled: true, sender: message => sent.push(message)})
  const old = notifier.schedule({accountKey: 'old', body: 'cancel'}, 50)
  const current = notifier.schedule({accountKey: 'new', title: 'Usage', body: 'Ready'}, 5)
  notifier.cancelScheduled('old')
  assert.deepEqual(await old, {delivered: false, reason: 'cancelled', deliveryMode:'none'})
  assert.deepEqual(await current, {delivered: true, reason:null, deliveryMode:'in-process'})
  assert.equal(notifier.permissionState, 'granted')
  const later = notifier.schedule({accountKey: 'new', body: 'cancel'}, 50)
  notifier.setEnabled(false)
  assert.equal((await later).reason, 'cancelled')
  assert.deepEqual(sent, [{title: 'Usage', body: 'Ready'}])
})

test('OS failures return loggable results without leaking exception details', async () => {
  const notifier = createNotifier({enabled: true, sender: async () => { throw new Error('private') }})
  assert.deepEqual(await notifier.send({}), {delivered: false, reason: 'delivery_failed', deliveryMode:'none'})
  let calls = 0
  const denied = createNotifier({enabled: true, permissionState: 'denied', sender() { calls++ }})
  assert.equal((await denied.send({})).reason, 'denied')
  const missing = createNotifier({enabled: true, sender() {
    calls++
    throw Object.assign(new Error('missing transport'), {code: 'ENOENT'})
  }})
  assert.equal((await missing.send({})).reason, 'unsupported')
  assert.equal((await missing.send({})).reason, 'unsupported')
  assert.equal(calls, 1)
})

test('collector coalesces polls and holds ownership until stopped work settles', async t => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let calls = 0
  const owner = createCollector({sources: [
    {id: 'first', collect({signal}) { calls++; started.resolve(signal); return release.promise }},
    {id: 'second', collect() { calls++ }},
  ]})
  const other = createCollector()
  t.after(() => { release.resolve(); owner.stop(); other.stop() })
  assert.equal(owner.start(), true)
  const signal = await started.promise
  assert.equal(owner.triggerOnce(), owner.triggerOnce())
  assert.throws(() => other.start(), /already active/)
  const stopped = owner.disable()
  assert.ok(signal.aborted)
  assert.throws(() => other.triggerOnce(), /already active/)
  release.resolve({remaining: 50})
  assert.equal(await stopped, undefined)
  assert.equal(calls, 1)
  assert.equal(owner.start(), false)
  await owner.triggerOnce()
  assert.equal(calls, 1)
  assert.equal(other.start(), true)
  await other.stop()
})

test('collector stop allows restart while disable shuts down all polling', {timeout: 5000}, async t => {
  let calls = 0
  const second = Promise.withResolvers()
  const collector = createCollector({intervalMs: 10, sources: [
    {id: 'one', collect() { return ++calls }},
  ], onSnapshot(snapshot) { if (snapshot.snapshotVersion === 2) second.resolve() }})
  t.after(() => collector.stop())
  collector.start()
  await second.promise
  await collector.stop()
  await delay(40)
  assert.equal(calls, 2)
  collector.start()
  await collector.triggerOnce()
  await collector.disable()
  await delay(40)
  assert.equal(calls, 3)
})

test('collector isolates errors, preserves timestamps and never invents a missing reading', async () => {
  const errors = []
  let count = 0
  const collector = createCollector({
    sources: [
      {id: 'a', collect() { if (count++) throw new Error('offline'); return {remaining: 0} }},
      {id: 'b', collect: async () => ({remaining: 40})},
      {id: 'c', collect: () => null},
    ],
    onError: (error, id) => errors.push(id),
  })
  const first = await collector.triggerOnce()
  const next = await collector.triggerOnce()
  assert.equal(next.snapshotVersion, first.snapshotVersion + 1)
  assert.deepEqual(first.sources[0].reading, {remaining: 0})
  assert.ok(first.sources[0].lastSuccessAt)
  assert.deepEqual(next.sources[0], {id: 'a', reading: null,
    lastSuccessAt: first.sources[0].lastSuccessAt, error: 'source_failed'})
  assert.deepEqual(next.sources[1].reading, {remaining: 40})
  assert.equal(next.sources[2].lastSuccessAt, null)
  assert.deepEqual(errors, ['c', 'a', 'c'])
})

test('reader grants bind hello and reads, enforce environment and fail closed on revocation', async t => {
  const profile = {allowedEnvironments:['local'], scopes:['quota:read']}
  const token = randomUUID()
  const grants = new Map([[token, profile]])
  const {server, socketPath, connect} = await fixture(t, {readerGrants:grants})
  await assert.rejects(connect(), /unauthorized/)
  const reader = createIpcClient({socketPath, token})
  t.after(reader.close)
  assert.deepEqual((await reader.connect()).permissions, profile)
  const snapshot = buildContractFixture()
  snapshot.accounts[0].email = 'excluded'
  server.setAuthoritativeSnapshot(snapshot, {epoch:'e1', sequence:42, source:'collector'})
  const sync = await reader.read()
  assert.deepEqual(sync.permissions, profile)
  assert.equal(sync.publisherStatus, 'connected')
  assert.equal(sync.snapshot.snapshotVersion, 42)
  assert.doesNotMatch(JSON.stringify(sync.snapshot), /excluded|Studio|usage|agents|policy/)
  grants.set(token, {...profile, allowedEnvironments:['other']})
  assert.equal((await reader.read()).snapshot, null)
  grants.delete(token)
  await assert.rejects(reader.read(), /unauthorized/)
})

test('malformed normalized snapshots cannot replace a valid version', async t => {
  const {connect, server} = await fixture(t, {requireNormalized:true})
  const publisher = await connect('publisher')
  const snapshot = {...buildContractFixture(), snapshotVersion:42}
  await publisher.publish(snapshot)
  for (const changes of [{environment:'bad id'}, {accounts:[null]}, {accounts:[{...snapshot.accounts[0],
    groups:[{group:'x', windows:[{window:'bad'}]}]}]}, {sequence:-1}, {epoch:{}}, {quotas:'wrong'}]) {
    await assert.rejects(publisher.publish({...snapshot, sequence:43, snapshotVersion:43, ...changes}), /invalid_snapshot/)
  }
  assert.equal(server.getState().snapshot.sequence, 42)
  assert.equal(server.getState().snapshot.now, undefined)
})

test('WinRT toasts escape XML and cancel deterministic schedules without sharing daemon secrets', async t => {
  const calls = []
  const original = process.env.T3_UM_TEST_SECRET
  process.env.T3_UM_TEST_SECRET = 'sentinel'
  t.after(() => {
    if (original === undefined) delete process.env.T3_UM_TEST_SECRET
    else process.env.T3_UM_TEST_SECRET = original
  })
  const notifier = createNotifier({enabled:true, platform:'win32', now:() => 1000, execFileImpl(file, args, options, callback) {
    assert.equal(file, 'powershell.exe')
    calls.push({script:args.at(-1), env:{...options.env}})
    callback(null, '', '')
  }})
  const message = {accountKey:'account', eventKey:'event', title:'<x>&"\'', body:'</text><image />'}
  assert.equal((await notifier.send(message)).deliveryMode, 'in-process')
  assert.equal((await notifier.schedule(message, 60_000.75)).deliveryMode, 'os-scheduled')
  await notifier.schedule(message, 60_000)
  await notifier.cancelOsScheduled('account')
  await notifier.cleanupAll()
  const [show, first, second, cancel, cleanup] = calls
  assert.match(show.script, /ToastNotificationManager/)
  assert.match(show.env.T3_NOTICE_XML, /&lt;x&gt;&amp;&quot;&apos;/)
  assert.doesNotMatch(show.env.T3_NOTICE_XML, /<image/)
  assert.match(first.script, /ScheduledToastNotification/)
  assert.equal(first.env.T3_NOTICE_AT, '61001')
  assert.match(cancel.script, /RemoveFromSchedule/)
  assert.equal(first.env.T3_NOTICE_TAG, second.env.T3_NOTICE_TAG)
  assert.equal(first.env.T3_NOTICE_GROUP, cancel.env.T3_NOTICE_GROUP)
  assert.equal(cancel.env.T3_NOTICE_ACTION, 'cancel')
  assert.equal(cleanup.env.T3_NOTICE_ACTION, 'cleanup')
  assert.ok(calls.every(call => !Object.keys(call.env).some(key => /^T3_UM_/i.test(key))))
})

test('unavailable WinRT uses local timers and balloon fallback, never claims post-exit delivery', async () => {
  const calls = []
  const notifier = createNotifier({enabled:true, platform:'win32', execFileImpl(file, args, options, callback) {
    calls.push(args.at(-1))
    callback(args.at(-1).includes('ShowBalloonTip') ? null : new Error('unavailable'), '', '')
  }})
  assert.equal((await notifier.schedule({title:'Usage', body:'Ready'}, 10)).deliveryMode, 'fallback-balloon')
  assert.equal(calls.length, 3)
  assert.deepEqual(await notifier.testNotification(),
    {delivered:true, reason:null, deliveryMode:'fallback-balloon', permissionState:'granted'})
})

test('collector owns the lock across processes and releases it on stop', async t => {
  const dir = mkdtempSync(join(tmpdir(), 't3-lease-'))
  const lockPath = join(dir, 'collector.lock')
  const owner = createCollector({lockPath})
  t.after(async () => { await owner.stop(); rmSync(dir, {recursive:true, force:true}) })
  const other = () => spawnSync(process.execPath, ['--input-type=module', '-e',
    "import {createCollector} from './daemon/collector.js'; await createCollector({lockPath:process.argv[1]}).triggerOnce()",
    lockPath], {encoding:'utf8', windowsHide:true, timeout:5000})
  owner.start()
  const rejected = other()
  assert.notEqual(rejected.status, 0)
  assert.match(rejected.stderr, /Collector already active/)
  await owner.stop()
  assert.equal(other().status, 0)
  const crashed = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import {createCollector} from './daemon/collector.js'; createCollector({lockPath:process.argv[1]}).start(); process.exit(0)",
    lockPath], {encoding:'utf8', windowsHide:true, timeout:5000})
  assert.equal(crashed.status, 0)
  assert.equal(other().status, 0)
})

test('local bridge rejects missing, future or stale checks and reports consecutive failures', async t => {
  const dir = mkdtempSync(join(tmpdir(), 't3-source-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const filePath = join(dir, 'source.json')
  const reading = buildContractFixture()
  const source = createJsonFileSource({filePath, now:() => reading.now, maxAgeMs:10_000})
  writeFileSync(filePath, JSON.stringify(reading))
  const result = await source.collect()
  assert.equal(result.now, undefined)
  assert.equal(result.accounts[0].checkedAt, reading.generatedAt)
  const offline = []
  const collector = createCollector({sources:[source], onOffline:info => offline.push(info.status)})
  for (const checkedAt of [undefined, reading.expiresAt, new Date(reading.now - 10_001).toISOString()]) {
    reading.accounts[0].groups[0].windows[0].checkedAt = checkedAt
    writeFileSync(filePath, JSON.stringify(reading))
    assert.equal((await collector.triggerOnce()).sources[0].error, 'source_failed')
  }
  assert.deepEqual(offline, ['stale', 'offline'])
})
