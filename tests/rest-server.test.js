import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {get} from 'node:http'
import {createHash} from 'node:crypto'
import {runInNewContext} from 'node:vm'
import {setTimeout as delay} from 'node:timers/promises'
import * as api from '../core/projection.js'
import {createRestServer} from '../daemon/rest.js'
import {renderServicePopoutHtml} from '../daemon/popout-view.js'

const spec = JSON.parse(readFileSync(new URL('../docs/api/openapi.json', import.meta.url), 'utf8'))
const full = {
  scopes:['health:read', 'inventory:read', 'quota:read', 'usage:read', 'agents:read', 'advice:read', 'display:read'],
  allowedEnvironments:['local'], allowedRuns:['run1'], allowSnapshot:true, allowHistory:true, allowAgents:true
}
const display = {scopes:['display:read'], allowedEnvironments:['local'], allowSnapshot:true}
const snapshot = '/snapshot?environment=local'
const events = '/events?environment=local'
const auth = token => ({Authorization:'Bearer ' + token})

// fetch() refuses these ports, and an ephemeral port can land on one of them.
const blockedPorts = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101,
  102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514,
  515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659,
  4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080])

async function setup(t, options = {}) {
  const state = api.buildContractFixture()
  let server, started
  for (let attempt = 0; attempt < 50; attempt++) {
    server = createRestServer({port:0, getSnapshot:() => state, ...options})
    assert.equal(server.address(), null)
    started = await server.start()
    if (!blockedPorts.has(Number(new URL(started.url).port))) break
    await server.close()
  }
  const {url, address} = started
  t.after(() => server.close())
  assert.equal(address, '127.0.0.1')
  const token = server.issueToken({id:'full', permissions:full})
  const request = (path, secret = token, headers = {}) =>
    fetch(url + path, {headers:{...auth(secret), ...headers}})
  return {server, state, url, token, request}
}

async function problem(response, status, code) {
  assert.equal(response.status, status)
  assert.equal(response.headers.get('content-type'), 'application/problem+json')
  const body = await response.json()
  assert.deepEqual(Object.keys(body).sort(), ['code', 'requestId', 'status', 'title', 'type'])
  assert.equal(body.status, status)
  assert.equal(body.code, code)
  assert.match(body.requestId, /^[\w-]+$/)
}

async function openStream(response) {
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/event-stream')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  return async () => {
    while (!buffer.includes('\n\n')) {
      const {value, done} = await reader.read()
      if (done) return null
      buffer += value
    }
    const end = buffer.indexOf('\n\n')
    const [id, name, data] = buffer.slice(0, end).split('\n')
    buffer = buffer.slice(end + 2)
    assert.equal(name, 'event: monitor')
    const parsed = JSON.parse(data.slice(6))
    assert.equal(id, 'id: ' + parsed.epoch + ':' + parsed.sequence)
    return parsed
  }
}

test('all 12 OpenAPI reads match core, including typed filters and the initial SSE frame', {timeout:5000}, async t => {
  const {request, state, server} = await setup(t)
  const advice = {role:'worker', complexity:'high', allowPaid:false, minRemainingPercent:25.5}
  const inputs = {
    accounts:{status:'enabled'}, quotas:{period:'weekly', limit:4}, usage:{range:'24h'}, agents:{run:'run1'},
    recommendations:advice, budget:{...advice, provider:'p2', account:'a2', group:'standard'}
  }
  const denied = server.issueToken({id:'denied', permissions:{...full, scopes:[]}})
  assert.equal(Object.keys(spec.paths).length, 12)
  for (const [path, {get:{operationId:name}}] of Object.entries(spec.paths)) {
    const params = {environment:'local', ...inputs[name]}
    const route = path + '?' + new URLSearchParams(params)
    const expected = name === 'health' ? api.queryHealth(state, full) :
      api['query' + name[0].toUpperCase() + name.slice(1)](state, params, full)
    assert.equal(expected.ok, true, path)
    await problem(await request(route, denied), 403, 'forbidden')
    const response = await request(spec.servers[0].url + route)
    assert.equal(response.status, 200, path)
    if (name === 'events') {
      const next = await openStream(response)
      assert.deepEqual(await next(), expected.data)
    } else assert.deepEqual(await response.json(), api.toContractResponse(expected), path)
  }
})

test('loopback, exact authority and origin, no ambient credentials, safe errors and authenticated help', async t => {
  for (const host of ['0.0.0.0', '::', 'example.com', '127.0.0.1.example.com'])
    assert.throws(() => createRestServer({host, getSnapshot:api.buildContractFixture}), /loopback/)
  const {request, token, url} = await setup(t)
  const forged = await new Promise((resolve, reject) => {
    get(url + snapshot, {headers:{...auth(token), Host:'example.com'}}, res => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject)
  })
  assert.equal(forged, 403)
  for (const Origin of ['null', 'https://example.com', url + '.example.com'])
    await problem(await request(snapshot, token, {Origin}), 403, 'forbidden')
  const valid = await request(snapshot, token, {Origin:url})
  assert.equal(valid.status, 200)
  assert.equal(valid.headers.has('access-control-allow-origin'), false)
  const anonymous = await fetch(url + snapshot)
  assert.equal(anonymous.headers.get('www-authenticate'), 'Bearer')
  await problem(anonymous, 401, 'unauthenticated')
  await problem(await request(snapshot, 'x'.repeat(43)), 401, 'unauthenticated')
  await problem(await fetch(url + '/help'), 401, 'unauthenticated')
  assert.deepEqual((await (await request('/help')).json()).paths.sort(), Object.keys(spec.paths).sort())
  await problem(await request('/constructor'), 404, 'not_found')
  const post = await fetch(url + snapshot, {method:'POST', headers:auth(token)})
  assert.equal(post.headers.get('allow'), 'GET')
  await problem(post, 405, 'method_not_allowed')
})

test('invalid parameters, environment and run restrictions, pagination and expired cursors', async t => {
  const {request, state, server} = await setup(t)
  for (const route of ['/snapshot', snapshot + '&environment=local', snapshot + '&extra=1',
    '/health?environment=local&ignore=1', '/accounts?environment=local&limit=0x10',
    '/usage?environment=local', '/recommendations?environment=local&role=a&complexity=low&allowPaid=1'])
    await problem(await request(route), 400, 'invalid_argument')
  await problem(await request('/health?environment=other'), 403, 'forbidden')
  await problem(await request('/agents?environment=local&run=other'), 403, 'forbidden')
  const path = '/accounts?environment=local&limit=1'
  const first = await (await request(path)).json()
  const page = path + '&cursor=' + first.meta.nextCursor
  assert.equal((await (await request(page)).json()).data[0].account, 'a2')
  state.sequence++
  server.publishEvent({...state, kind:'changed'})
  await problem(await request(page), 409, 'cursor_expired')
})

test('health can degrade independently, reader failures reveal no internal data', async t => {
  const health = {...api.buildContractFixture(), source:'disconnected'}
  const {request, server} = await setup(t, {getHealthState:() => health, getSnapshot:() => { throw Error('internal') }})
  assert.deepEqual(await (await request('/health?environment=local')).json(),
    api.toContractResponse(api.queryHealth(health, full)))
  const response = await request(snapshot)
  assert.doesNotMatch(await response.clone().text(), /internal/)
  await problem(response, 503, 'unavailable')
  const restricted = server.issueToken({id:'screen', permissions:display})
  await problem(await request('/accounts?environment=local', restricted), 403, 'forbidden')
  await problem(await request('/usage?environment=local'), 400, 'invalid_argument')
})

test('a silent publisher cannot keep a cached online response past its deadline', async t => {
  const state = api.buildContractFixture()
  delete state.now
  const {request, token} = await setup(t, {getSnapshot:() => state})
  state.expiresAt = new Date(Date.now() + 200).toISOString()
  const first = await request(snapshot)
  assert.equal((await first.json()).meta.source, 'online')
  await delay(220)
  const later = await request(snapshot, token, {'If-None-Match':first.headers.get('etag')})
  assert.equal(later.status, 200)
  assert.equal((await later.json()).meta.source, 'disconnected')
})

test('rate limits include cache hits and apply separately to each token', async t => {
  const {request, server} = await setup(t, {rateLimitPerMin:1})
  assert.equal((await request(snapshot)).status, 200)
  const limited = await request(snapshot)
  assert.ok(Number(limited.headers.get('retry-after')) > 0)
  await problem(limited, 429, 'rate_limited')
  const second = server.issueToken({id:'other', permissions:display})
  assert.equal((await request(snapshot, second)).status, 200)
})

test('ten clients share one snapshot read, grants isolate caches and publication invalidates ETags', async t => {
  let reads = 0
  const state = api.buildContractFixture()
  const {server, request, token} = await setup(t, {getSnapshot:async () => { reads++; return state }, cacheTtlMs:5000})
  const clients = Array.from({length:10}, (_, i) => server.issueToken({id:'client' + i, permissions:display}))
  const results = await Promise.all(clients.map(client => request(snapshot, client)))
  assert.ok(results.every(r => r.status === 200))
  assert.equal(new Set(results.map(r => r.headers.get('etag'))).size, 10)
  const conditional = {'If-None-Match':results[0].headers.get('etag')}
  const hits = await Promise.all(clients.map(() => request(snapshot, clients[0], conditional)))
  assert.ok(hits.every(r => r.status === 304))
  assert.equal(reads, 1)
  assert.equal((await request(snapshot, token, conditional)).status, 200)
  state.sequence++
  server.publishEvent({...state, kind:'changed'})
  const fresh = await request(snapshot, clients[0], conditional)
  assert.equal(fresh.status, 200)
  assert.equal((await fresh.json()).meta.sequence, state.sequence)
  assert.equal(reads, 2)
  server.revokeToken('client0')
  await problem(await request(snapshot, clients[0], conditional), 401, 'unauthenticated')
  const replacement = server.issueToken({id:'client0', permissions:{...display, allowSnapshot:false}})
  await problem(await request(snapshot, replacement, conditional), 403, 'forbidden')
})

test('SSE limits frames to the subscribed environment and closes all streams of a revoked token', {timeout:5000}, async t => {
  const {server, request, token, state} = await setup(t)
  const other = server.issueToken({id:'other', permissions:display})
  const a = await openStream(await request(events))
  const b = await openStream(await request(events, token, {'Last-Event-ID':'old:1'}))
  const c = await openStream(await request(events, other))
  const initial = api.queryEvents(state, {environment:'local'}, full).data
  assert.deepEqual(await a(), initial)
  assert.deepEqual(await b(), {...initial, kind:'resync'})
  assert.deepEqual(await c(), initial)
  server.publishEvent({...initial, environment:'other', epoch:'hidden'})
  assert.equal(server.publishEvent({...initial, environment:'local', epoch:'bad\nid'}), false)
  const next = {...initial, sequence:43}
  server.publishEvent({...next, environment:'local', hidden:'private', accounts:state.accounts})
  for (const read of [a, b, c]) assert.deepEqual(await read(), next)
  server.revokeToken('full')
  assert.equal(await a(), null)
  assert.equal(await b(), null)
  await problem(await request(events), 401, 'unauthenticated')
  server.publishEvent({...next, environment:'local', kind:'offline'})
  assert.deepEqual(await c(), {...next, kind:'offline'})
  server.revokeAll()
  assert.equal(await c(), null)
  await problem(await request(snapshot, other), 401, 'unauthenticated')
})

test('revocation during an asynchronous read prevents delivery even if the grant ID is reused', async t => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const {server, request, state} = await setup(t, {getSnapshot:() => {
    started.resolve()
    return pending.promise
  }})
  const response = request(snapshot)
  await started.promise
  server.revokeToken('full')
  server.issueToken({id:'full', permissions:full})
  pending.resolve(state)
  await problem(await response, 401, 'unauthenticated')
})

test('pop-out is opt-in, serves no credentials, and restricts the page to same-origin display reads', async t => {
  const {request} = await setup(t)
  await problem(await request('/display/popout'), 404, 'not_found')
  const {url, token, request:enabled} = await setup(t, {enablePopoutView:true})
  const response = await fetch(url + '/display/popout')
  assert.equal(response.status, 200)
  const html = await response.text()
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  const digest = createHash('sha256').update(script).digest('base64')
  assert.ok(response.headers.get('content-security-policy').includes("script-src 'sha256-" + digest + "'"))
  assert.match(html, /prefers-color-scheme:dark/)
  assert.doesNotMatch(html, /localStorage|sessionStorage|window\.opener|innerHTML/)
  assert.ok(!html.includes(token))
  assert.throws(() => renderServicePopoutHtml({apiBase:'https://example.com'}))
  assert.ok(renderServicePopoutHtml({title:'</title><img>'}).includes('&lt;img&gt;'))
  await problem(await enabled(snapshot, token, {'X-Monitor-Display':'1'}), 403, 'forbidden')
})

test('standalone page renders live data, clears on disconnect and stops retrying on revocation', {timeout:15000}, async t => {
  async function until(ready) {
    while (!ready()) await delay(10, undefined, {signal:t.signal})
  }
  const {url, server, state} = await setup(t, {enablePopoutView:true})
  const secret = server.issueToken({id:'screen', permissions:display})
  const html = await (await fetch(url + '/display/popout')).text()
  const element = () => ({
    children:[], append(...nodes) { this.children.push(...nodes) }, replaceChildren() { this.children = [] }
  })
  const nodes = Object.fromEntries(['connect', 'state', 'rows', 'stop', 'environment', 'token'].map(id => [id, element()]))
  const urls = []
  let cookie
  const document = {body:{dataset:{base:'/api/v1'}}, getElementById:id => nodes[id], createElement:element}
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document, window:{addEventListener() {}}, AbortController, TextDecoderStream, setTimeout, clearTimeout,
    fetch:async (path, options) => {
      urls.push(path)
      assert.equal(options.credentials, 'same-origin')
      assert.ok(!path.includes(secret) && !options.headers.Authorization)
      const response = await fetch(url + path, {...options, headers:{...options.headers, ...(cookie && {cookie})}})
      if (path === '/popout/session') cookie = response.headers.get('set-cookie').split(';')[0]
      return response
    }
  })
  t.after(() => nodes.stop.onclick())
  nodes.token.value = secret
  nodes.environment.value = 'local'
  nodes.connect.onsubmit({preventDefault() {}})
  assert.equal(nodes.token.value, '')
  await until(() => nodes.rows.children.length === 4 && urls.length === 3)
  state.sequence++
  state.accounts[0].groups[0].windows[0].remaining = 12
  server.publishEvent({...state, kind:'changed'})
  await until(() => nodes.rows.children[0]?.children[1].textContent === '12% left')
  server.revokeToken('screen')
  await until(() => nodes.rows.children.length === 0)
  await until(() => nodes.state.textContent.includes('revoked'))
  assert.equal(nodes.connect.hidden, false)
  assert.deepEqual(urls, ['/popout/session', ...[snapshot, events, snapshot, snapshot].map(path => '/api/v1' + path)])
})

test('display sessions are opt-in, scoped, redacted and expire with the grant', async t => {
  const {url, server, token} = await setup(t, {enablePopoutView:true})
  assert.deepEqual(server.getPopoutInfo(), {enabled:true, url:url + '/popout'})
  assert.equal((await fetch(url + '/popout')).status, 200)
  assert.equal((await fetch(url + '/popout?token=' + token)).status, 400)
  const login = token => fetch(url + '/popout/session', {method:'POST', body:JSON.stringify({token})})
  assert.equal((await login(token)).status, 403)
  const grant = server.issueDisplayGrant({environment:'local', ttlMs:60_000})
  const metadata = server.listGrants()
  assert.ok(!JSON.stringify(metadata).includes(token) && !JSON.stringify(metadata).includes(grant.token))
  assert.deepEqual(metadata[1].scopes, ['display:read'])
  assert.equal(metadata[1].expiresAt - metadata[1].createdAt, 60_000)
  metadata[1].scopes.push('quota:read')
  const response = await login(grant.token)
  assert.equal(response.status, 204)
  assert.match(response.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/)
  const headers = {cookie:response.headers.get('set-cookie').split(';')[0]}
  const read = path => fetch(url + '/api/v1' + path, {headers})
  assert.equal((await read(snapshot)).status, 200)
  assert.equal((await read('/snapshot?environment=other')).status, 403)
  assert.equal((await read('/quotas?environment=local')).status, 403)
  server.revokeToken(grant.tokenId)
  assert.equal(server.listGrants()[1].revoked, true)
  assert.equal((await read(snapshot)).status, 401)
  const brief = server.issueDisplayGrant({ttlMs:10})
  await delay(30)
  assert.equal((await login(brief.token)).status, 401)
  const {port} = server.address()
  await server.close()
  assert.deepEqual(server.getPopoutInfo(), {enabled:false, url:null})
  const stable = createRestServer({port, getSnapshot:api.buildContractFixture})
  t.after(() => stable.close())
  assert.equal((await stable.start()).url, url)
  assert.deepEqual(stable.getPopoutInfo(), {enabled:false, url:null})
})
