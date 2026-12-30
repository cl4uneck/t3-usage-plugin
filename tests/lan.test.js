import test from 'node:test'
import assert from 'node:assert/strict'
import {createConnection} from 'node:net'
import {get as httpsGet} from 'node:https'
import {spawnSync} from 'node:child_process'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createLanServer, createPairingSession, projectLanSnapshot} from '../daemon/lan.js'

const publicOrigin = 'https://display.example.test'
const grant = {environment:'local', provider:'p1', account:'raw-login', group:'private-group', alias:'Desk 1'}
const generatedAt = '2026-12-17T09:00:00Z'
const row = {alias:'Desk 1', period:'weekly', quality:'fresh', remainingPercent:67, checkedAt:generatedAt, resetsAt:null}
const projected = {source:'online', generatedAt, rows:[row]}
const quota = {...grant, ...row, alias:'untrusted', login:'raw-login', email:'person@example.test',
  path:'private/folder', secret:'private-token', window:'private-window'}
const snapshot = {
  meta:{environment:'local', source:'online', generatedAt, epoch:'secret-epoch'},
  data:{accounts:[{provider:grant.provider, account:grant.account, status:'enabled', email:quota.email}], quotas:[quota, {...quota, account:'other'}, {...quota, provider:'other'},
    {...quota, group:'other'}, {...quota, hidden:true}], secrets:['private-token']},
}

const bearer = token => ({Authorization:'Bearer ' + token})

async function start(t, options) {
  const lan = createLanServer({trustedTunnel:true, publicOrigin, now:() => Date.parse(generatedAt), ...options})
  t.after(() => lan.close())
  const url = await lan.start()
  const get = (path, headers) => fetch(url + '/lan/' + path, {headers, signal:AbortSignal.timeout(5000)})
  const request = (code, headers) => fetch(url + '/lan/pair/request', {
    method:'POST', headers:{'Content-Type':'application/json', ...headers},
    body:JSON.stringify({code, deviceName:'Test phone'}),
  })
  const status = (id, headers) => get('pair/status?requestId=' + id, headers)
  async function pair(aliasScope = [grant]) {
    const {requestId} = await (await request(lan.beginPairing().code)).json()
    const {deviceId} = lan.approvePairing(requestId, {aliasScope})
    const {token} = await (await status(requestId)).json()
    assert.ok(token)
    return {token, deviceId}
  }
  return {lan, get, request, status, pair}
}

test('LAN stays off until started and refuses insecure or misconfigured listeners', async () => {
  const lan = createLanServer()
  assert.equal(lan.enabled, false)
  assert.equal(lan.getPairingQrPayload(), null)
  assert.throws(() => lan.beginPairing(), /disabled/)
  await assert.rejects(lan.start(), /TLS/)
  for (const options of [
    {host:'0.0.0.0'}, {host:'0.0.0.0', trustedTunnel:true}, {host:'::', trustedTunnel:true},
    {trustedTunnel:'true'}, {tls:{cert:'missing key'}}, {trustedTunnel:true, publicOrigin:'http://display.test'},
    {trustedTunnel:true, publicOrigin:publicOrigin + '/?token=secret'},
  ]) {
    const server = createLanServer(options)
    try { await assert.rejects(server.start(), /TLS|HTTPS/) }
    finally { await server.close() }
  }
})

test('disabling during startup leaves no listener or pairing session', {timeout:3000}, async () => {
  const lan = createLanServer({trustedTunnel:true})
  await Promise.all([lan.start(), lan.close()])
  assert.equal(lan.enabled, false)
  assert.equal(lan.getPairingQrPayload(), null)
  assert.throws(() => lan.beginPairing(), /disabled/)
})

test('QR is the HTTPS pairing page alone, with no code, request ID or token', async t => {
  const {lan, get, pair} = await start(t)
  const {token} = await pair()
  const {code} = lan.beginPairing()
  assert.equal(lan.getPairingQrPayload(), publicOrigin + '/lan/pair')
  const info = lan.getPairingInfo()
  assert.deepEqual(info, {pairingUrl:publicOrigin + '/lan/pair', qrText:publicOrigin + '/lan/pair',
    expiresAt:Date.parse(generatedAt) + 120_000})
  assert.ok(!JSON.stringify(info).includes(code))
  assert.ok(!JSON.stringify(lan.listDevices()).includes(token))
  const page = await get('pair')
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('access-control-allow-origin'), null)
  assert.equal(page.headers.get('cache-control'), 'no-store')
  assert.equal(page.headers.get('cross-origin-resource-policy'), 'same-origin')
  const {port, hostname} = new URL(page.url)
  const noHostStatus = await new Promise((resolve, reject) => {
    const socket = createConnection({host:hostname, port}, () => {
      socket.write('GET /lan/pair HTTP/1.0\r\nConnection: close\r\n\r\n')
    })
    let raw = ''
    socket.on('data', chunk => { raw += chunk })
    socket.on('end', () => resolve(Number(raw.split(' ')[1])))
    socket.on('error', reject)
  })
  assert.equal(noHostStatus, 403)
  const html = await page.text()
  assert.match(html, /viewport/)
  assert.ok(!html.includes(code) && !html.includes(token))
  assert.equal((await get('pair', {Origin:'https://unrelated.test'})).status, 403)
  assert.equal((await get('snapshot')).status, 401)
  assert.equal((await get('events')).status, 401)
  assert.equal((await get('snapshot?token=' + token)).status, 401)
  assert.equal((await get('mcp', bearer(token))).status, 404)
})

test('pairing codes lock on failure five, expire at two minutes and cannot be reused', async t => {
  let time = 1000
  const now = () => time
  const session = createPairingSession({now, maxAttempts:1})
  assert.match(session.code, /^[A-F0-9]{8}$/)
  assert.equal(session.expiresAt, time + 120_000)
  assert.equal(session.verify('incorrect'), false)
  assert.equal(session.locked, true)
  assert.equal(session.verify(session.code), false)
  const {lan, request, status} = await start(t, {now})
  const {code} = lan.beginPairing()
  const wrong = code === '00000000' ? '11111111' : '00000000'
  for (let i = 1; i <= 5; i++) assert.equal((await request(wrong)).status, i === 5 ? 429 : 403)
  assert.equal((await request(code)).status, 429)
  const expired = lan.beginPairing()
  time += 120_000
  assert.equal((await request(expired.code)).status, 403)
  assert.deepEqual(lan.pendingApproval, [])
  const fresh = lan.beginPairing()
  const {requestId} = await (await request(fresh.code)).json()
  assert.equal((await request(fresh.code)).status, 403)
  time += 120_000
  assert.equal(lan.approvePairing(requestId), null)
  assert.deepEqual(await (await status(requestId)).json(), {status:'expired'})
})

test('host denial is final and concurrent polls receive just one approved token', async t => {
  const {lan, get, request, status} = await start(t)
  const denied = await (await request(lan.beginPairing().code)).json()
  assert.equal(lan.denyPairing(denied.requestId), true)
  assert.equal(lan.approvePairing(denied.requestId), null)
  assert.deepEqual(await (await status(denied.requestId)).json(), {status:'denied'})

  const response = await request(lan.beginPairing().code)
  assert.equal(response.status, 202)
  const pending = await response.json()
  const {requestId} = pending
  assert.ok(requestId)
  assert.deepEqual(pending, {status:'pending', requestId})
  assert.deepEqual(lan.pendingApproval, [{requestId, deviceName:'Test phone'}])
  assert.deepEqual(lan.listPending(), lan.pendingApproval)
  assert.deepEqual(await (await status(requestId)).json(), {status:'pending'})
  assert.equal((await get('snapshot', bearer(requestId))).status, 401)
  const aliasScope = [grant]
  const {deviceId} = lan.approvePairing(requestId, {aliasScope})
  aliasScope.length = 0
  assert.equal(lan.approvePairing(requestId), null)
  const polls = await Promise.all([status(requestId), status(requestId)])
  const results = await Promise.all(polls.map(poll => poll.json()))
  assert.equal(results.filter(result => result.token).length, 1)
  assert.deepEqual(results.find(result => !result.token), {status:'approved'})
  const approved = results.find(result => result.token)
  assert.deepEqual(approved, {status:'approved', deviceId, token:approved.token})
  lan.publishSnapshot(snapshot)
  assert.deepEqual(await (await get('snapshot', bearer(approved.token))).json(), {...projected, ageMs:0})
  assert.equal((await get('snapshot', bearer('a'.repeat(43)))).status, 401)
})

test('projection requires explicit grants and rejects unexpected strings and nested payloads', () => {
  assert.deepEqual(projectLanSnapshot(snapshot, {aliases:[grant]}), projected)
  const [account] = snapshot.data.accounts
  for (const accounts of [[], null, [null], [{...account, account:'other'}], [{...account, hidden:true}], [{...account, status:'disabled'}]]) {
    assert.deepEqual(projectLanSnapshot({...snapshot, data:{accounts, quotas:[quota]}}, {aliases:[grant]}).rows, [])
  }
  for (const aliases of [[], [{...grant, environment:'elsewhere'}], [{...grant, alias:quota.email}],
    [{...grant, alias:quota.path}]]) assert.deepEqual(projectLanSnapshot(snapshot, {aliases}).rows, [])
  const bad = {meta:{...snapshot.meta, source:quota.email, generatedAt:'private-token'},
    data:{quotas:[{...quota, checkedAt:quota.path, resetsAt:quota.email, period:quota.login,
      quality:'private-token', remainingPercent:{secret:'private-token'}}]}}
  assert.deepEqual(projectLanSnapshot(bad, {aliases:[grant]}), {
    source:'disconnected', generatedAt:null, rows:[{alias:'Desk 1', period:'other', quality:'unavailable',
      remainingPercent:null, checkedAt:null, resetsAt:null}],
  })
})

test('browser claim requires the original cookie and keeps the approved token out of JavaScript', async t => {
  const {lan, get, request, status} = await start(t)
  const response = await request(lan.beginPairing().code, {'X-Lan-Client':'browser', Origin:publicOrigin})
  const {requestId} = await response.json()
  const proof = response.headers.get('set-cookie').split(';')[0]
  lan.approvePairing(requestId, {aliasScope:[grant]})
  assert.deepEqual(await (await status(requestId)).json(), {status:'expired'})
  const approval = await status(requestId, {Cookie:proof})
  assert.equal((await approval.json()).token, undefined)
  const cookie = approval.headers.get('set-cookie')
  assert.match(cookie, /^__Host-monitor=[\w-]+; Path=\/; Secure; HttpOnly; SameSite=Strict$/)
  assert.equal((await status(requestId, {Cookie:proof})).headers.get('set-cookie'), null)
  lan.publishSnapshot(snapshot)
  assert.deepEqual(await (await get('snapshot', {Cookie:cookie.split(';')[0]})).json(), {...projected, ageMs:0})
})

async function openStream(get, token) {
  const response = await get('events', bearer(token))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/event-stream')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  return async () => {
    while (!buffer.includes('\n\n')) {
      const {done, value} = await reader.read()
      if (done) return null
      buffer += value
    }
    const end = buffer.indexOf('\n\n')
    const frame = buffer.slice(0, end)
    buffer = buffer.slice(end + 2)
    assert.match(frame, /^data: /)
    return JSON.parse(frame.slice(6))
  }
}

test('five SSE streams share one published snapshot and revocation closes only the selected device', async t => {
  const {lan, get, pair} = await start(t)
  const phone = await pair()
  const other = await pair([])
  let reads = 0
  const collector = {get data() { reads++; return snapshot.data }, meta:snapshot.meta}
  lan.publishSnapshot(collector)
  assert.equal(reads, 1)
  const clients = await Promise.all(Array.from({length:5}, () => openStream(get, phone.token)))
  for (const next of clients) assert.deepEqual(await next(), {...projected, ageMs:0})
  assert.equal(reads, 1)
  const another = await openStream(get, other.token)
  assert.deepEqual(await another(), {...projected, ageMs:0, rows:[]})
  lan.publishSnapshot({...snapshot, data:{quotas:[{...quota, remainingPercent:0}]}})
  for (const next of clients) assert.deepEqual(await next(), {...projected, ageMs:0, rows:[{...row, remainingPercent:0}]})
  assert.equal(reads, 1)
  assert.equal(lan.revokeDevice(phone.deviceId), true)
  for (const next of clients) assert.equal(await next(), null)
  for (const path of ['snapshot', 'events']) assert.equal((await get(path, bearer(phone.token))).status, 401)
  assert.deepEqual(await another(), {...projected, ageMs:0, rows:[]})
  assert.equal((await get('snapshot', bearer(other.token))).status, 200)
  lan.revokeAllDevices()
  assert.equal(await another(), null)
  assert.equal((await get('snapshot', bearer(other.token))).status, 401)
  const repaired = await pair()
  assert.deepEqual((await (await get('snapshot', bearer(repaired.token))).json()).rows, [])
})

test('expiry, revocation before claim and shutdown invalidate access', async t => {
  let time = 0
  const {lan, get, pair, request, status} = await start(t, {now:() => time, sessionTtlMs:60_000})
  const {requestId} = await (await request(lan.beginPairing().code)).json()
  const {deviceId} = lan.approvePairing(requestId, {aliasScope:[grant]})
  lan.revokeDevice(deviceId)
  assert.deepEqual(await (await status(requestId)).json(), {status:'expired'})
  const phone = await pair()
  time += 60_000
  assert.equal((await get('snapshot', bearer(phone.token))).status, 401)
  const replacement = await pair()
  await lan.close()
  assert.equal(lan.enabled, false)
  const url = await lan.start()
  assert.equal((await fetch(url + '/lan/snapshot', {headers:bearer(replacement.token)})).status, 401)
})

test('LAN heartbeat ages silent publications without waiting for another snapshot', {timeout:5000}, async t => {
  let time = Date.parse(generatedAt)
  const {lan, get, pair} = await start(t, {now:() => time, staleAfterMs:100, heartbeatMs:20})
  const {token, deviceId} = await pair()
  assert.deepEqual(lan.listDevices(), [{deviceId, deviceName:'Test phone', expiresAt:time + 86_400_000}])
  lan.publishSnapshot(snapshot)
  const next = await openStream(get, token)
  assert.equal((await next()).rows[0].quality, 'fresh')
  time += 101
  let stale
  do { stale = await next() } while (stale.ageMs === 0)
  assert.deepEqual(stale, {...projected, source:'disconnected', ageMs:101, rows:[{...row, quality:'stale'}]})
  assert.deepEqual(await (await get('snapshot', bearer(token))).json(), stale)
  lan.revokeDevice(deviceId)
  assert.deepEqual(lan.listDevices(), [])
})

test('LAN accepts explicit local TLS files and rejects ambiguous public origins', async t => {
  for (const publicOrigin of ['https://user:pass@example.test', 'https://example.test/../', 'https://example.test#x'])
    await assert.rejects(createLanServer({trustedTunnel:true, publicOrigin}).start(), /HTTPS/)
  const dir = await mkdtemp(join(tmpdir(), 'monitor-cert-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  const tlsCertPath = join(dir, 'cert.pem'), tlsKeyPath = join(dir, 'key.pem')
  const args = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', tlsKeyPath, '-out', tlsCertPath]
  let cert = spawnSync('openssl', args)
  if (cert.error?.code === 'ENOENT' && process.platform === 'win32')
    cert = spawnSync(join(process.env.ProgramFiles, 'Git', 'usr', 'bin', 'openssl.exe'), args)
  assert.equal(cert.status, 0, String(cert.stderr))
  const lan = createLanServer({tlsCertPath, tlsKeyPath})
  t.after(() => lan.close())
  const url = await lan.start()
  const ca = await readFile(tlsCertPath)
  assert.equal(lan.getPairingInfo().qrText, url + '/lan/pair')
  const status = await new Promise((resolve, reject) => {
    httpsGet(url + '/lan/pair', {ca}, response => {
      response.resume()
      resolve(response.statusCode)
    }).on('error', reject)
  })
  assert.equal(status, 200)
})
