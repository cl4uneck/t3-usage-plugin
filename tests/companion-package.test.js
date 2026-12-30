import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {execFile, spawn, spawnSync} from 'node:child_process'
import {promisify} from 'node:util'
import {pathToFileURL} from 'node:url'
import {tmpdir} from 'node:os'
import {join, resolve, sep} from 'node:path'
import {createInterface} from 'node:readline'

const root = resolve(import.meta.dirname, '..')
const zip = join(root, 'artifacts', 't3-usage-monitor-companion.zip')

function extract(dest) {
  const quote = value => "'" + value.replaceAll("'", "''") + "'"
  const [file, args] = process.platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath ${quote(zip)} -DestinationPath ${quote(dest)} -Force`]]
    : ['python3', ['-c', 'import sys,zipfile;zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', zip, dest]]
  const result = spawnSync(file, args, {encoding:'utf8', windowsHide:true})
  assert.equal(result.status, 0, result.stderr)
}

test('the extracted companion package runs standalone outside the repository', {timeout:90_000}, async t => {
  // The companion archive is ignored by Git. Always exercise this checkout's runtime.
  const packaged = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['scripts/package.py', '--companion-only'], {cwd:root, windowsHide:true, encoding:'utf8', timeout:30_000})
  assert.equal(packaged.status, 0, packaged.stderr)
  const base = mkdtempSync(join(tmpdir(), 'um-pkg-'))
  assert.ok(!(base + sep).startsWith(root + sep))
  const pkg = join(base, 'pkg')
  const state = join(base, 'state')
  const tokenFile = join(base, 'mcp.token')
  let service, publisher, mcp, daemon
  t.after(async () => {
    mcp?.kill()
    publisher?.close()
    await service?.stop()
    daemon?.kill()
    rmSync(base, {recursive:true, force:true})
  })
  extract(pkg)
  assert.ok(existsSync(join(pkg, 'daemon', 'index.js')))
  assert.ok(existsSync(join(pkg, 'core', 'mcp-tools.json')))
  assert.ok(!existsSync(join(pkg, 'docs')), 'the package must not depend on docs/')
  assert.doesNotMatch(readFileSync(join(pkg, 'core', 'mcp-tools.json'), 'utf8'), /\p{Script=Cyrillic}/u)

  const env = {...process.env}
  for (const key of Object.keys(env)) if (key.startsWith('T3_UM_')) delete env[key]
  const cli = (...args) => spawnSync(process.execPath, [join(pkg, 'daemon', 'index.js'), ...args],
    {cwd:pkg, env, encoding:'utf8', windowsHide:true, timeout:30_000})

  assert.equal(cli('--help').status, 0)
  const status = cli('status', '--state-dir', state)
  assert.equal(status.status, 0, status.stderr)
  assert.equal(JSON.parse(status.stdout).running, false)

  const issued = cli('grants', '--issue', 'mcp', '--env', 'local', '--scopes', 'quota:read,advice:read',
    '--out', tokenFile, '--state-dir', state)
  assert.equal(issued.status, 0, issued.stderr)
  const token = readFileSync(tokenFile, 'utf8').trim()
  assert.ok(token.length >= 20 && !/\s/.test(token))
  assert.ok(!(issued.stdout + issued.stderr).includes(token))
  const listed = cli('grants', '--list', '--state-dir', state)
  assert.equal(listed.status, 0)
  assert.ok(!(listed.stdout + listed.stderr).includes(token))
  assert.equal(JSON.parse(listed.stdout).length, 1)

  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\um-pkg-' + randomUUID()
    : join(base, 'ipc.sock')
  daemon = spawn(process.execPath, [join(pkg, 'daemon', 'index.js'), 'start', '--ipc', '--rest',
    '--popout', '--obs', '--pi-kiosk', '--json', '--state-dir', state],
  {cwd:pkg, env:{...env, T3_UM_IPC_PATH:socketPath, T3_UM_PI_TOKEN:randomUUID()}, windowsHide:true, stdio:['ignore', 'pipe', 'pipe']})
  let stderr = ''
  daemon.stderr.on('data', chunk => { stderr += chunk })
  const exited = new Promise(done => daemon.once('exit', done))
  const started = await new Promise((done, fail) => {
    const lines = createInterface({input:daemon.stdout})
    lines.once('line', line => done(JSON.parse(line)))
    daemon.once('exit', code => fail(new Error('daemon exited ' + code + ' ' + stderr)))
  })
  assert.equal(started.running, true)
  const {rest} = started.endpoints
  const page = async (url, pattern) => {
    assert.match(new URL(url).hostname, /^(127\.0\.0\.1|\[::1\]|localhost)$/)
    const response = await fetch(url, {signal:AbortSignal.timeout(5000)})
    assert.equal(response.status, 200, url)
    assert.match(response.headers.get('content-type'), /text\/html/)
    assert.match(await response.text(), pattern)
  }
  await page(new URL('/popout', rest).href, /<html/i)
  await page(new URL('/obs', started.endpoints.obs).href, /<html/i)
  await page(started.endpoints.piKiosk, /<html/i)
  daemon.kill()
  await exited
  assert.equal(JSON.parse(cli('status', '--state-dir', state).stdout).running, false)

  // Only the daemon API can mint an OBS session. Import it from the extraction,
  // with REST disabled and a separate socket for the standalone MCP process.
  const load = file => import(pathToFileURL(join(pkg, file)).href)
  const {createCompanionDaemon} = await load('daemon/index.js')
  const {createIpcClient} = await load('daemon/ipc.js')
  const {buildContractFixture} = await load('core/projection.js')
  const ipcPath = socketPath + '-live'
  const publishToken = randomUUID(), piToken = randomUUID()
  service = createCompanionDaemon({stateDir:state, enableIpc:true, ipc:{socketPath:ipcPath, publishToken},
    enableObs:true, enablePiKiosk:true, piKiosk:{token:piToken}})
  const {obs, piKiosk, rest:disabled} = await service.start()
  assert.equal(disabled, undefined)
  assert.equal(service.rest, null)
  publisher = createIpcClient({socketPath:ipcPath, role:'publisher', token:publishToken})
  await publisher.connect()
  const snapshot = buildContractFixture()
  const now = Date.now()
  const iso = ms => new Date(now + ms).toISOString()
  snapshot.generatedAt = iso(0)
  snapshot.expiresAt = iso(90_000)
  snapshot.snapshotVersion = snapshot.sequence
  delete snapshot.now
  const [visible, hidden] = snapshot.accounts
  hidden.hidden = true
  visible.groups[0].windows[1].remaining = 65
  for (const account of snapshot.accounts) {
    account.email = 'private@example.invalid'
    for (const row of [account, ...account.groups[0].windows]) {
      row.checkedAt = iso(0)
      row.validUntil = iso(120_000)
      if (row.window) row.resetsAt = iso(3_600_000)
    }
  }
  await publisher.publish(snapshot)
  const displayToken = service.obs.createSession().token
  const login = await fetch(obs + '/obs/session', {method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({token:displayToken})})
  assert.equal(login.status, 204)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  assert.ok(cookie.startsWith('t3_um_obs_session=') && !cookie.includes(displayToken))
  const headers = {cookie}
  assert.equal((await fetch(obs + '/obs/snapshot?token=' + displayToken, {headers})).status, 401)
  const providers = [{driver:'antigravity', remainingPercent:65, resetsAt:iso(3_600_000)}]
  const widget = await fetch(obs + '/obs/snapshot', {headers})
  assert.equal(widget.status, 200)
  assert.deepEqual(await widget.json(), {providers})
  const kiosk = await fetch(piKiosk + '/snapshot', {headers:{Authorization:'Bearer ' + piToken}})
  assert.equal(kiosk.status, 200)
  const payload = await kiosk.json()
  assert.ok(Number.isSafeInteger(payload.ageMs) && payload.ageMs >= 0 && payload.ageMs <= Date.now() - now)
  assert.deepEqual(payload, {sourceState:'fresh', ageMs:payload.ageMs, providers})

  const entry = join(pkg, 'daemon', 'mcp.js')
  const scopes = 'quotas,resets,recommendations,budget'
  mcp = spawn(process.execPath, [entry], {
    cwd:pkg, windowsHide:true, stdio:['pipe', 'pipe', 'pipe'],
    env:{...env, T3_UM_IPC_PATH:ipcPath, T3_UM_READ_TOKEN:token,
      T3_UM_SCOPES:scopes, T3_UM_ENVIRONMENTS:'local'},
  })
  const redacted = text => {
    for (const secret of [token, publishToken, piToken, displayToken, cookie.split('=')[1], ipcPath, tokenFile,
      hidden.displayAlias, visible.displayAlias, visible.email]) {
      assert.ok(!text.includes(secret) && !text.includes(JSON.stringify(secret).slice(1, -1)))
    }
  }
  const replies = createInterface({input:mcp.stdout})[Symbol.asyncIterator]()
  const ask = async (id, method, params = {}) => {
    mcp.stdin.write(JSON.stringify({jsonrpc:'2.0', id, method, params}) + '\n')
    const {value} = await Promise.race([replies.next(), new Promise((_, fail) =>
      setTimeout(() => fail(new Error('MCP timeout for ' + method)), 10_000).unref())])
    redacted(value)
    return JSON.parse(value)
  }
  const init = await ask(1, 'initialize', {protocolVersion:'2025-06-18', capabilities:{},
    clientInfo:{name:'package-test', version:'1'}})
  assert.ok(init.result.serverInfo)
  mcp.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  const tools = (await ask(2, 'tools/list')).result.tools
  assert.ok(tools.every(tool => tool.name && tool.inputSchema))
  const names = tools.map(tool => tool.name)
  assert.deepEqual(names, ['get_provider_limits', 'get_reset_times', 'recommend_provider', 'check_delegation_budget'])
  const call = (id, name, args) => ask(id, 'tools/call', {name, arguments:{environment:'local', ...args}})
  const limits = (await call(3, 'get_provider_limits')).result.structuredContent
  assert.deepEqual(limits.data.map(q => [q.account, q.remainingPercent]), [['a1', 100], ['a1', 65]])
  const advice = (await call(4, 'recommend_provider', {role:'worker', complexity:'medium'})).result.structuredContent
  assert.equal(advice.data.verdict, 'eligible')
  assert.deepEqual(advice.data.candidate, {provider:'p1', account:'a1', group:'gemini'})
  assert.equal((await call(5, 'list_providers')).error.code, -32003)
  mcp.stdin.end()
  mcp.kill()

  const result = await promisify(execFile)(process.execPath, [join(pkg, 'scripts', 'register-mcp.mjs'),
    '--diagnose', '--ipc-path', ipcPath, '--mcp-entry', entry, '--read-token-file', tokenFile, '--scopes', scopes],
  {env, cwd:pkg, windowsHide:true, timeout:15_000})
  redacted(result.stdout + result.stderr)
  const diagnosis = JSON.parse(result.stdout)
  assert.equal(diagnosis.status, 'connected')
  assert.equal(diagnosis.ipcAvailable, true)
  assert.equal(diagnosis.protocol, '2025-11-25')
  assert.deepEqual(diagnosis.tools, names)
  assert.equal(diagnosis.source, 'online')
  assert.equal(diagnosis.freshness, 'fresh')
  publisher.close()
  await service.stop()
  const cleaned = cli('cleanup', '--state-dir', state)
  assert.equal(cleaned.status, 0, cleaned.stderr)
  assert.equal(JSON.parse(cleaned.stdout).cleaned, true)
  assert.deepEqual(JSON.parse(cli('grants', '--list', '--state-dir', state).stdout), [])
  assert.equal(JSON.parse(cli('status', '--state-dir', state).stdout).running, false)
})
