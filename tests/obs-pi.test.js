import test from 'node:test'
import assert from 'node:assert/strict'
import {get} from 'node:http'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
import {buildContractFixture} from '../core/projection.js'
import {createObsServer, projectObsSnapshot} from '../daemon/obs.js'
import {createPiCollector, createKioskPayload, renderPiKioskHtml, createPiKioskServer, createFileLeaseStore} from '../daemon/pi.js'

const reset = '2027-01-02T00:00:00.000Z'
const privateFields = {
  instanceId:'private-instance', displayName:'Private User', account:'private-account',
  login:'private-login', email:'private@example.invalid', apiKey:'private-key', path:'/private/path',
  raw:{secret:'private-secret'},
}
const snapshot = {
  ...privateFields, context:{...privateFields, usedPercentage:40},
  providers:[
    {...privateFields, driver:'codex', usageLimits:{windows:[{...privateFields, usedPercent:70, resetsAt:reset}]}},
    {driver:'codex', groups:[{...privateFields, windows:[{used:15, reset:Date.parse(reset)+1000}]}]},
    {driver:'claudeAgent', remainingPercent:0},
    {driver:'private-login', remainingPercent:'private-key', resetsAt:'/private/path'},
  ],
}
const projected = {
  providers:[{driver:'codex', remainingPercent:30, resetsAt:reset}, {driver:'claudeAgent', remainingPercent:0}],
  contextPercent:40,
}
const anonymous = value => assert.doesNotMatch(JSON.stringify(value), /private|@example|instanceId|account|login|email|apiKey|secret/i)

test('OBS projects only selected driver aggregates from host windows and v1 data', () => {
  assert.deepEqual(projectObsSnapshot(snapshot), projected)
  assert.deepEqual(projectObsSnapshot(snapshot, {metrics:['resets'], allowedDrivers:['codex']}), {
    providers:[{driver:'codex', resetsAt:reset}],
  })
  assert.deepEqual(projectObsSnapshot(snapshot, {allowedDrivers:[]}), {providers:[]})
  assert.deepEqual(projectObsSnapshot(snapshot, {metrics:['account', 'metadata']}), {providers:[]})
  const data = {
    accounts:[privateFields],
    quotas:[{...privateFields, provider:'codex', remainingPercent:12},
      {provider:'codex', hidden:true, remainingPercent:1},
      {provider:'private-login', remainingPercent:55}],
    resets:[{...privateFields, provider:'codex', expectedAt:reset}],
  }
  assert.deepEqual(projectObsSnapshot({meta:privateFields, data}), {
    providers:[{driver:'codex', remainingPercent:12, resetsAt:reset}, {driver:'other', remainingPercent:55}],
  })
  const account = {account:'blocked', provider:'codex'}
  for (const blocked of [{hidden:true}, {status:'disabled'}, {environment:'remote'}]) {
    const input = {data:{accounts:[{...account, ...blocked}], quotas:[{...account, remainingPercent:1}],
      resets:[{...account, expectedAt:reset}], providers:[{driver:'codex', remainingPercent:2, ...blocked}]}}
    assert.deepEqual(projectObsSnapshot(input), {providers:[]})
  }
})

async function openObs(t, getSnapshot = () => snapshot) {
  const server = createObsServer({getSnapshot, port:0})
  assert.equal(server.address(), null)
  const {url, address} = await server.start()
  t.after(() => server.close())
  assert.equal(address, '127.0.0.1')
  const session = server.createSession({label:'private-label'})
  assert.equal(session.url, url + '/obs')
  assert.deepEqual(server.listSessions(), [{sessionId:session.sessionId, expiresAt:session.expiresAt}])
  return {server, ...session, url}
}

function requestStatus(url, headers) {
  return new Promise((resolve, reject) => {
    get(url, {headers}, response => {
      response.resume()
      resolve(response.statusCode)
    }).on('error', reject)
  })
}

test('OBS validates authority, origin, token and routes before reading any data', async t => {
  assert.throws(() => createObsServer({getSnapshot:() => snapshot, host:'0.0.0.0'}), /loopback/)
  assert.throws(() => createObsServer({getSnapshot:() => snapshot, host:'0.0.0.0', allowNonLoopback:true}), /loopback/)
  let reads = 0
  const {url, token} = await openObs(t, () => { reads++; return snapshot })
  const path = url + '/obs/snapshot?token=' + token
  for (const host of ['127.0.0.1:1', 'host.invalid', 'localhost.invalid:' + new URL(url).port])
    assert.equal(await requestStatus(path, {host}), 403)
  for (const origin of ['null', 'https://host.invalid', url + '.invalid'])
    assert.equal(await requestStatus(path, {origin}), 403)
  for (const route of ['/obs', '/obs/events', '/obs/snapshot']) {
    assert.equal(await requestStatus(url + route), route === '/obs' ? 200 : 401)
    assert.equal(await requestStatus(url + route + '?token=wrong'), 401)
  }
  assert.equal(await requestStatus(path + '&token=wrong'), 401)
  assert.equal(await requestStatus(path, {authorization:'Bearer wrong'}), 401)
  assert.equal(await requestStatus(url + '/admin?token=' + token), 404)
  assert.equal((await fetch(path, {method:'POST'})).status, 405)
  assert.equal(reads, 0)
})

async function readStream(url, headers) {
  const response = await fetch(url + '/obs/events', {headers, signal:AbortSignal.timeout(5000)})
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  return async () => {
    while (!buffer.includes('\n\n')) {
      const {value, done} = await reader.read()
      if (done) return null
      buffer += value
    }
    const end = buffer.indexOf('\n\n')
    const frame = buffer.slice(0, end)
    buffer = buffer.slice(end + 2)
    assert.match(frame, /^data: /)
    anonymous(frame)
    return JSON.parse(frame.slice(6))
  }
}

test('OBS serves anonymous HTML, JSON and SSE and revokes each display independently', async t => {
  let current = snapshot
  const {server, url, token, sessionId} = await openObs(t, () => current)
  const page = await fetch(url + '/obs')
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/)
  assert.equal(page.headers.get('access-control-allow-origin'), null)
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
  const html = await page.text()
  anonymous(html)
  assert.ok(!html.includes(token))
  assert.match(html, /background: transparent/)
  assert.match(html, /new EventSource\('\/obs\/events/)
  const json = await fetch(url + '/obs/snapshot', {headers:{authorization:'Bearer ' + token, origin:url}})
  assert.equal(json.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await json.json(), projected)
  assert.doesNotMatch(html, /\?token=|location\.search/)
  const login = await fetch(url + '/obs/session', {method:'POST', body:JSON.stringify({token})})
  assert.equal(login.status, 204)
  assert.match(login.headers.get('set-cookie'), /^t3_um_obs_session=[\w-]+; HttpOnly; SameSite=Strict; Path=\/obs$/)
  const headers = {cookie:login.headers.get('set-cookie').split(';')[0]}
  assert.ok(!headers.cookie.includes(token))
  assert.deepEqual(await (await fetch(url + '/obs/snapshot', {headers})).json(), projected)
  assert.equal((await fetch(url + '/obs/snapshot?token=' + token, {headers})).status, 401)
  const next = await readStream(url, headers)
  assert.deepEqual(await next(), projected)
  const second = server.createSession({label:'private-second'})
  const other = await readStream(url, {Authorization:'Bearer ' + second.token})
  assert.deepEqual(await other(), projected)
  // Opening a second stream may also refresh the first.
  assert.deepEqual(await next(), projected)
  current = {...snapshot, context:{usedPercentage:58}}
  await server.publish()
  assert.equal((await next()).contextPercent, 58)
  assert.equal((await other()).contextPercent, 58)
  assert.equal(server.revokeSession(sessionId), true)
  assert.equal(await next(), null)
  assert.equal(await requestStatus(url + '/obs/snapshot', headers), 401)
  for (const path of ['/obs', '/obs/events', '/obs/snapshot'])
    assert.equal(await requestStatus(url + path + '?token=' + token), 401)
  await server.publish()
  assert.equal((await other()).contextPercent, 58)
  await server.close()
  assert.equal(await other(), null)
})

test('OBS expiry invalidates both the bearer and the cookie and removes session metadata', async t => {
  const server = createObsServer({getSnapshot:() => snapshot, sessionTtlMs:250})
  t.after(() => server.close())
  const {url} = await server.start()
  const {token, expiresAt} = server.createSession()
  const headers = {Authorization:'Bearer ' + token}
  const login = await fetch(url + '/obs/session', {method:'POST', headers})
  const cookie = login.headers.get('set-cookie').split(';')[0]
  await delay(Math.max(0, expiresAt - Date.now()) + 25)
  assert.deepEqual(server.listSessions(), [])
  assert.equal(await requestStatus(url + '/obs/snapshot', headers), 401)
  assert.equal(await requestStatus(url + '/obs/events', {cookie}), 401)
})

test('OBS rechecks authorization when an asynchronous snapshot completes', async t => {
  const pending = Promise.withResolvers()
  const started = Promise.withResolvers()
  const {server, url, token, sessionId} = await openObs(t, () => { started.resolve(); return pending.promise })
  const response = fetch(url + '/obs/snapshot', {headers:{Authorization:'Bearer ' + token}, signal:AbortSignal.timeout(5000)})
  await started.promise
  server.revokeSession(sessionId)
  assert.equal((await response).status, 401)
  pending.resolve(snapshot)
})

function fixture() {
  let time = 1000, owner = 'pc', expires = 2000
  const source = {
    approved:true, credentials:Buffer.from('private-key'), calls:0,
    fetch() { this.calls++; return {...snapshot, checkedAt:time} },
  }
  const leaseStore = {
    tryAcquire(id, ttl) {
      if (owner && time < expires && owner !== id) return false
      owner = id
      expires = time + ttl
      return true
    },
    release(id) { if (owner === id) owner = null },
  }
  const options = {nodeId:'pi', source, leaseStore, now:() => time}
  return {source, leaseStore, options, advance:ms => { time += ms }}
}

test('Pi yields to the PC, acquires an expired lease, and ages the last real measurement offline', async () => {
  const {options, source, advance, leaseStore} = fixture()
  assert.throws(() => createPiCollector({...options, source:{fetch:source.fetch}}), /approved/)
  const pi = createPiCollector(options)
  assert.deepEqual(await pi.poll(), {sourceState:'cached-offline', ageMs:null, providers:[]})
  assert.equal(source.calls, 0)
  advance(1000)
  const first = await pi.poll()
  assert.deepEqual(first, {...projected, sourceState:'fresh', ageMs:0})
  assert.equal(source.calls, 1)
  assert.equal(leaseStore.tryAcquire('pc', 1000), false)
  advance(60_000)
  source.fetch = () => { throw Error('private-key') }
  assert.deepEqual(await pi.poll(), {...projected, sourceState:'cached-offline', ageMs:60_000})
  advance(5000)
  source.fetch = () => ({...snapshot, checkedAt:2000})
  assert.equal((await pi.poll()).sourceState, 'cached-offline')
  advance(120_000)
  assert.equal(leaseStore.tryAcquire('pc', 10_000), true)
  source.fetch = () => { source.calls++; return snapshot }
  assert.equal((await pi.poll()).ageMs, 185_000)
  assert.equal(source.calls, 1)
  await pi.stop()
})

test('Pi runs autonomously, coalesces polls and ignores late readings after revocation', async () => {
  const {options, source, advance, leaseStore} = fixture()
  const pending = Promise.withResolvers()
  const started = Promise.withResolvers()
  advance(1000)
  const bytes = source.credentials
  let wiped = false
  source.revoke = () => { wiped = true }
  source.fetch = ({signal}) => { source.calls++; started.resolve(signal); return pending.promise }
  const pi = createPiCollector(options)
  assert.equal(pi.start(), true)
  const signal = await started.promise
  const result = pi.poll()
  assert.equal(source.calls, 1)
  await pi.revoke()
  assert.equal(signal.aborted, true)
  assert.equal(wiped, true)
  assert.equal(source.credentials, null)
  assert.ok(bytes.every(byte => byte === 0))
  assert.equal(leaseStore.tryAcquire('pc', 5000), true)
  pending.resolve(snapshot)
  assert.deepEqual(await result, {sourceState:'revoked', ageMs:null, providers:[]})
  assert.equal(pi.start(), false)
  assert.equal((await pi.poll()).sourceState, 'revoked')
  assert.equal(source.calls, 1)
})

test('Pi timer retries after lease expiry and never promotes cached data on its own', async t => {
  const {options, advance, source} = fixture()
  t.mock.timers.enable({apis:['setInterval']})
  const pi = createPiCollector({...options, intervalMs:1000})
  pi.start()
  await pi.poll()
  assert.equal(source.calls, 0)
  advance(1000)
  t.mock.timers.tick(1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(source.calls, 1)
  assert.equal(pi.getSnapshot().sourceState, 'fresh')
  advance(2000)
  assert.equal(pi.getSnapshot().sourceState, 'cached-offline')
  await pi.revoke()
  t.mock.timers.tick(5000)
  assert.equal(source.calls, 1)
})

test('Pi requires measured data and honors v1 freshness and adapter revocation', async () => {
  const {options, advance, source} = fixture()
  advance(1000)
  const pi = createPiCollector(options)
  source.fetch = () => ({...snapshot, generatedAt:2000})
  assert.equal((await pi.poll()).sourceState, 'cached-offline')
  const row = {provider:'codex', remainingPercent:10, checkedAt:1800, quality:'stale'}
  source.fetch = () => ({meta:{source:'online'}, data:{quotas:[row]}})
  assert.equal((await pi.poll()).sourceState, 'cached-offline')
  source.fetch = () => ({quotas:[row]})
  assert.equal((await pi.poll()).sourceState, 'cached-offline')
  assert.equal(createKioskPayload({quotas:[row], sourceState:'fresh'}, {now:2000}).sourceState, 'cached-offline')
  row.quality = 'fresh'
  assert.deepEqual(await pi.poll(), {
    sourceState:'fresh', ageMs:200, providers:[{driver:'codex', remainingPercent:10}],
  })
  source.fetch = () => ({sourceState:'revoked'})
  assert.deepEqual(await pi.poll(), {sourceState:'revoked', ageMs:null, providers:[]})
  assert.equal(source.credentials, null)
})

test('kiosk exposes only aggregates, source state and measurement age in either layout', () => {
  const reading = {...snapshot, checkedAt:2000, sourceState:'fresh', validUntil:3000}
  assert.deepEqual(createKioskPayload(reading, {now:2500}), {...projected, sourceState:'fresh', ageMs:500})
  assert.deepEqual(createKioskPayload(reading, {now:3000}), {...projected, sourceState:'cached-offline', ageMs:1000})
  assert.deepEqual(createKioskPayload({...reading, sourceState:'revoked'}), {sourceState:'revoked', ageMs:null, providers:[]})
  assert.equal(createKioskPayload({...snapshot, generatedAt:2000}, {now:2000}).sourceState, 'cached-offline')
  for (const [orientation, width, height] of [['landscape', 800, 480], ['portrait', 480, 800]]) {
    const html = renderPiKioskHtml({orientation, apiBase:'/kiosk', ...privateFields})
    anonymous(html)
    assert.ok(html.includes('100%, ' + width + 'px'))
    assert.ok(html.includes('100dvh, ' + height + 'px'))
    assert.match(html, /@media \(orientation:portrait\)/)
    assert.match(html, /LIVE/)
    assert.match(html, /CACHED \(offline · /)
    assert.match(html, /REVOKED/)
    assert.match(html, /\/kiosk\/snapshot/)
  }
  assert.throws(() => renderPiKioskHtml({apiBase:'//private.invalid?key=private-key'}))
  assert.doesNotMatch(renderPiKioskHtml({title:'</title><script>alert(1)</script>'}), /<script>alert/)
})

function scopedSnapshot() {
  const state = buildContractFixture()
  const enabled = state.accounts[1]
  state.providers[1].driver = 'codex'
  state.accounts = [enabled, ...[{hidden:true}, {status:'disabled'}, {environment:'remote'}].map((fields, i) =>
    ({...state.accounts[0], account:'blocked' + i, provider:'p2', ...fields}))]
  return state
}

test('OBS filters accounts before aggregation and clears expired or mismatched readings', async t => {
  const state = scopedSnapshot()
  const {url, token} = await openObs(t, () => state)
  const login = await fetch(url + '/obs/session', {method:'POST', headers:{authorization:'Bearer ' + token}})
  const headers = {cookie:login.headers.get('set-cookie').split(';')[0]}
  const read = async () => (await fetch(url + '/obs/snapshot', {headers})).json()
  const visible = await read()
  assert.deepEqual(visible.providers.map(p => [p.driver, p.remainingPercent]), [['codex', 60]])
  state.environment = 'remote'
  assert.deepEqual(await read(), {sourceState:'offline', providers:[]})
  state.environment = 'local'
  state.accounts[0].groups[0].windows[0].quality = 'stale'
  assert.deepEqual(await read(), {sourceState:'stale', providers:[]})
  state.source = 'disconnected'
  assert.deepEqual(await read(), {sourceState:'offline', providers:[]})
  assert.deepEqual(projectObsSnapshot(null), {sourceState:'offline', providers:[]})
})

test('file lease coordinates processes, rejects stale releases and expires', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-lease-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  const file = join(dir, 'store.db')
  let time = 500
  const options = {now:() => time}
  const pc = createFileLeaseStore(file, options)
  const pi = createFileLeaseStore(file, options)
  assert.equal(pc.acquire('pc', 100), true)
  assert.equal(pi.acquire('pi', 100), false)
  assert.equal(pi.renew('pc', 100), false)
  assert.equal(pi.release('pc'), false)
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import {createFileLeaseStore} from './daemon/pi.js'; process.exitCode = createFileLeaseStore(process.argv[1], {now:()=>510}).acquire('other',100) ? 1 : 0", file])
  assert.equal(child.status, 0, String(child.stderr))
  time += 50
  assert.equal(pc.renew('pc', 100), true)
  assert.deepEqual(pi.current(), {owner:'pc', expiresAt:650})
  time += 100
  assert.equal(pi.current(), null)
  assert.equal(pc.renew('pc', 100), false)
  assert.equal(pi.tryAcquire('pi', 50), true)
  assert.equal(pc.release('pc'), false)
  assert.equal(pi.release('pi'), true)
  assert.equal(pc.current(), null)
})

test('Pi kiosk serves a clean display shell and only authorized anonymous measurements', async t => {
  const state = scopedSnapshot()
  const token = 'private-kiosk-token'
  const server = createPiKioskServer({getSnapshot:() => state, orientation:'portrait', token})
  t.after(() => server.close())
  const {url} = await server.start()
  const html = await (await fetch(url)).text()
  anonymous(html)
  assert.match(html, /class="portrait"/)
  assert.match(html, /\/session/)
  assert.equal((await fetch(url + '/snapshot')).status, 401)
  const headers = {Authorization:'Bearer ' + token}
  assert.equal((await fetch(url + '/snapshot?token=' + token, {headers})).status, 401)
  const read = async headers => (await fetch(url + '/snapshot', {headers})).json()
  const result = await read(headers)
  assert.deepEqual(result, {sourceState:'fresh', ageMs:0, providers:[{driver:'codex', remainingPercent:60,
    resetsAt:'2026-12-17T12:00:00.000Z'}]})
  anonymous(result)
  const login = await fetch(url + '/session', {method:'POST', body:JSON.stringify({token})})
  assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/)
  const cookie = {cookie:login.headers.get('set-cookie').split(';')[0]}
  assert.deepEqual(await read(cookie), result)
  server.publish({...state, environment:'other'})
  assert.deepEqual(await read(cookie), {sourceState:'cached-offline', ageMs:null, providers:[]})
  server.revokeAll()
  for (const auth of [headers, cookie])
    assert.equal((await fetch(url + '/snapshot', {headers:auth})).status, 401)
  assert.equal((await fetch(url + '/session', {method:'POST', headers})).status, 401)
})
