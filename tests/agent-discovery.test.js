import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {spawnSync, execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {randomUUID} from 'node:crypto'
import {createIpcServer} from '../daemon/ipc.js'
import {buildContractFixture} from '../core/projection.js'
import {buildMcpRegistration, detectRegistrationConflict, applyRegistration, removeRegistration, diagnoseRegistration, parseTomlRegistration} from '../scripts/register-mcp.mjs'

const validToml = value => assert.equal(spawnSync('python', ['-c', 'import sys, tomllib; tomllib.loads(sys.stdin.read())'], {input:value, encoding:'utf8'}).status, 0)
const entry = () => buildMcpRegistration({mcpEntryPath: '/adapter.mjs', ipcPath: '/socket'})
test('registration is local stdio with limited explicit scopes', () => {
  const value = entry()
  assert.equal(value.command, 'node')
  assert.deepEqual(value.args, ['/adapter.mjs'])
  assert.deepEqual(value.env, {T3_UM_IPC_PATH: '/socket', T3_UM_SCOPES: 'quotas,resets,recommendations,budget', T3_UM_ENVIRONMENTS: 'local'})
  assert.equal('url' in value, false)
  assert.throws(() => buildMcpRegistration({mcpEntryPath: '/adapter', ipcPath: '/socket', scopes: ['quotas,admin']}))
})
test('conflicts require force, updates and removal preserve input', () => {
  const original = {other: true, mcpServers: {'t3-usage-monitor': {command: 'other', args: []}, other: {command: 'other'}}}
  const before = structuredClone(original)
  assert.equal(detectRegistrationConflict(original, entry()).conflict, true)
  assert.equal(applyRegistration(original, entry()).action, 'conflict')
  const updated = applyRegistration(original, entry(), {force: true})
  assert.equal(updated.action, 'updated')
  assert.equal(applyRegistration(updated.config, entry()).action, 'unchanged')
  assert.equal(applyRegistration({}, entry()).action, 'added')
  assert.deepEqual(original, before)
  const removed = removeRegistration(updated.config)
  assert.equal(removed.mcpServers['t3-usage-monitor'], undefined)
  assert.deepEqual(removed.mcpServers.other, {command: 'other'})
})
test('diagnostics distinguish configuration, scope and IPC observations without claiming discovery', () => {
  const missing = diagnoseRegistration({}, {})
  assert.equal(missing.registered, false)
  assert.equal(missing.protocol, 'unknown')
  assert.match(missing.nextSteps.join(' '), /fresh session/)
  const config = applyRegistration({}, entry()).config
  const healthy = diagnoseRegistration(config, {ipcAvailable: true})
  assert.equal(healthy.stdioOnly, true)
  assert.equal(healthy.scopes.matches, true)
  assert.equal(healthy.tools, 'unknown')
  assert.equal(healthy.freshness, 'unknown')
  assert.equal(diagnoseRegistration(config, {ipcAvailable: false}).ipcAvailable, false)
  config.mcpServers['t3-usage-monitor'].env.T3_UM_SCOPES = 'quotas'
  assert.ok(diagnoseRegistration(config).scopes.missing.includes('budget'))
  config.mcpServers['t3-usage-monitor'].url = 'http://example.invalid'
  assert.equal(diagnoseRegistration(config).stdioOnly, false)
})
test('CLI dry run never modifies the supplied configuration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-test-'))
  try {
    const config = join(dir, 'config.json')
    const original = '{"mcpServers": {}}\n'
    await writeFile(config, original)
    const run = spawnSync(process.execPath, [resolve('scripts/register-mcp.mjs'), '--config', config, '--mcp-entry', resolve('daemon/mcp.js'), '--ipc-path', '/socket', '--dry-run'], {encoding: 'utf8'})
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stdout, /Dry run: added/)
    assert.equal(await readFile(config, 'utf8'), original)
  } finally { await rm(dir, {recursive: true, force: true}) }
})
test('read-only skill has frontmatter and remains concise', async () => {
  const skill = await readFile('skills/t3-usage-monitor-read/SKILL.md', 'utf8')
  assert.match(skill, /^---\r?\nname: t3-usage-monitor-read\r?\ndescription: .+\r?\n---/)
  assert.ok(skill.split(/\r?\n/).length < 120)
})


test('Codex TOML registration preserves other sections, handles conflicts and removes only managed tables', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-toml-'))
  try {
    const config = join(dir, 'config.toml')
    const original = '# Codex settings\nmodel = "example"\n\n[mcp_servers.other]\ncommand = "other" # keep\n'
    await writeFile(config, original)
    const run = (...args) => { const result = spawnSync(process.execPath, [resolve('scripts/register-mcp.mjs'), '--config', config, ...args], {encoding: 'utf8'}); if (result.status === 0 && args.includes('--apply')) validToml(readFileSync(config, 'utf8')); return result }
    const options = ['--mcp-entry', resolve('daemon/mcp.js'), '--ipc-path', 'D:\\pipe\\"socket"']
    assert.equal(JSON.parse(run('--diagnose').stdout).registered, false)
    assert.match(run(...options, '--dry-run').stdout, /added/)
    assert.equal(await readFile(config, 'utf8'), original)
    assert.match(run(...options, '--apply').stdout, /added/)
    const applied = await readFile(config, 'utf8')
    assert.ok(applied.startsWith(original))
    assert.match(applied, /\\\\/)
    assert.equal(JSON.parse(run('--diagnose').stdout).registered, true)
    assert.match(run(...options, '--apply').stdout, /unchanged/)
    assert.equal(await readFile(config, 'utf8'), applied)
    const conflict = applied.replace('command = "node"', 'command = "different"')
    await writeFile(config, conflict)
    assert.equal(run(...options, '--apply').status, 1)
    assert.equal(await readFile(config, 'utf8'), conflict)
    assert.match(run(...options, '--apply', '--force').stdout, /updated/)
    assert.match(run('--remove', '--apply').stdout, /removed/)
    assert.equal((await readFile(config, 'utf8')).trimEnd(), original.trimEnd())
    await rm(config)
    assert.equal(JSON.parse(run('--diagnose').stdout).registered, false)
    assert.equal(run(...options, '--apply').status, 0)
    await writeFile(config, '[broken\n')
    const malformed = run('--diagnose')
    assert.equal(malformed.status, 1)
    assert.match(malformed.stderr, /Invalid TOML/)
  } finally { await rm(dir, {recursive: true, force: true}) }
})

test('Codex TOML quoted table names and inline environment are diagnosed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-toml-'))
  try {
    const config = join(dir, 'config.TOML')
    const run = () => spawnSync(process.execPath, [resolve('scripts/register-mcp.mjs'), '--config', config, '--diagnose'], {encoding: 'utf8'})
    for (const key of ['"t3-usage-monitor"', "'t3-usage-monitor'"]) {
      for (const env of [
        'env = { T3_UM_IPC_PATH = "secret", T3_UM_SCOPES = "quotas,resets,recommendations,budget", T3_UM_ENVIRONMENTS = "local" }',
        `[mcp_servers.${key}.env]\nT3_UM_IPC_PATH = "secret"\nT3_UM_SCOPES = "quotas,resets,recommendations,budget"\nT3_UM_ENVIRONMENTS = "local"`,
      ]) {
        await writeFile(config, `[mcp_servers.${key}]\ncommand = "node"\nargs = ["adapter"]\n${env}\n`)
        const result = run()
        assert.equal(result.status, 0, result.stderr)
        assert.equal(JSON.parse(result.stdout).stdioOnly, true)
        assert.doesNotMatch(result.stdout, /secret|adapter/)
      }
    }
  } finally { await rm(dir, {recursive: true, force: true}) }
})


test('Codex TOML preserves repeated array tables and multiline unrelated values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-toml-real-'))
  try {
    const config = join(dir, 'config.toml')
    const original = `# Codex configuration
[[projects]]
name = "first"
paths = [
  "a", # comment
  "b",
]
instructions = """First line
Second line
"""
[[projects]]
name = "second"
[profiles.work]
settings = { enabled = true, label = "work" }
`
    await writeFile(config, original)
    const run = (...args) => { const result = spawnSync(process.execPath, [resolve('scripts/register-mcp.mjs'), '--config', config, ...args], {encoding: 'utf8'}); if (result.status === 0 && args.includes('--apply')) validToml(readFileSync(config, 'utf8')); return result }
    const options = ['--mcp-entry', resolve('daemon/mcp.js'), '--ipc-path', '/socket']
    let applied
    for (const args of [['--diagnose'], [...options, '--apply'], [...options, '--apply'], ['--remove', '--apply']]) {
      const result = run(...args)
      assert.equal(result.status, 0, result.stderr)
      const contents = await readFile(config, 'utf8')
      assert.ok(contents.startsWith(original))
      if (args.includes('--apply') && !args.includes('--remove')) {
        if (applied !== undefined) assert.equal(contents, applied)
        else applied = contents
      }
      if (args.includes('--remove')) assert.equal(contents.trimEnd(), original.trimEnd())
    }
    for (const invalid of ['value = [\n "a"\n', 'value = """unclosed\n', '[broken\n', '[mcp_servers.t3-usage-monitor]\nargs = [\n']) {
      await writeFile(config, invalid)
      assert.equal(run('--diagnose').status, 1)
    }
  } finally { await rm(dir, {recursive: true, force: true}) }
})


test('dotted and inline registrations are diagnosed and cannot be overwritten', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-unmanaged-'))
  try {
    const file = join(dir, 'config.toml')
    const run = (...args) => spawnSync(process.execPath, [resolve('scripts/register-mcp.mjs'), '--config', file, ...args], {encoding:'utf8'})
    const options = ['--mcp-entry', resolve('daemon/mcp.js'), '--ipc-path', '/socket']
    for (const original of ['mcp_servers.t3-usage-monitor.command = "node"\n', '[mcp_servers]\n"t3-usage-monitor" = { command = "node", args = ["a"] }\n', 'mcp_servers = { t3-usage-monitor = { command = "node" } }\n', '[mcp_servers]\nt3-usage-monitor.env.T3_UM_IPC_PATH = "x"\n']) {
      await writeFile(file, original)
      assert.equal(JSON.parse(run('--diagnose').stdout).registered, true)
      assert.equal(detectRegistrationConflict(parseTomlRegistration(original).config, entry()).conflict, true)
      for (const args of [[...options, '--apply'], [...options, '--apply', '--force'], ['--remove', '--apply']]) {
        assert.equal(run(...args).status, 1)
        assert.equal(await readFile(file, 'utf8'), original)
      }
    }
  } finally { await rm(dir, {recursive:true, force:true}) }
})

test('quoted bracket headers and nested array tables survive edits and comments survive removal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-headers-'))
  try {
    const file = join(dir, 'config.toml')
    const original = `[projects."D:\\\\work\\\\[foo]"]\nlabel = "x"\n[projects.'[demo]']\nname = "x"\n[[items]]\n[items.env]\na = "1"\n[[items]]\n[items.env]\na = "2"\n`
    await writeFile(file, original)
    const run = (...args) => spawnSync(process.execPath, [resolve('scripts/register-mcp.mjs'), '--config', file, ...args], {encoding:'utf8'})
    assert.equal(run('--apply', '--mcp-entry', resolve('daemon/mcp.js'), '--ipc-path', '/socket').status, 0)
    let text = await readFile(file, 'utf8')
    assert.ok(text.startsWith(original))
    const validate = value => assert.equal(spawnSync('python', ['-c', 'import sys, tomllib; tomllib.loads(sys.stdin.read())'], {input:value, encoding:'utf8'}).status, 0)
    validate(text)
    text += '\n# next section comment\n[other]\nx = 1\n'
    await writeFile(file, text)
    assert.equal(run('--remove', '--apply').status, 0)
    text = await readFile(file, 'utf8')
    assert.ok(text.includes('# next section comment\n[other]'))
    validate(text)
  } finally { await rm(dir, {recursive:true, force:true}) }
})

test('registration equality ignores object key order', () => {
  const value = entry()
  const config = {mcpServers: {'t3-usage-monitor': {env: {...value.env}, args: value.args, command: value.command}}}
  assert.equal(detectRegistrationConflict(config, value).conflict, false)
})

test('TOML apply and remove preserve trailing bytes across two cycles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-toml-cycles-'))
  try {
    const config = join(dir, 'config.toml')
    for (const original of ['# comment\n[projects.example]\ntrust_level = "trusted"\n', '[project]\r\nname = "example"\r\n', '[project]\nname = "example"\n\n']) {
      await writeFile(config, original)
      for (let cycle = 0; cycle < 2; cycle++) {
        for (const args of [['--mcp-entry', resolve('daemon/mcp.js'), '--ipc-path', '/socket', '--apply'], ['--remove', '--apply']]) {
          const result = spawnSync(process.execPath, [resolve('scripts/register-mcp.mjs'), '--config', config, ...args], {encoding: 'utf8'})
          assert.equal(result.status, 0, result.stderr)
          validToml(await readFile(config, 'utf8'))
        }
        assert.equal(await readFile(config, 'utf8'), original)
      }
    }
    for (const trailing of ['\n# Keep this unrelated reminder\n', '\n# Keep this unrelated reminder']) {
      await writeFile(config, '[project]\nname = "example"\n')
      assert.equal(spawnSync(process.execPath, [resolve('scripts/register-mcp.mjs'), '--config', config, '--mcp-entry', resolve('daemon/mcp.js'), '--ipc-path', '/socket', '--apply'], {encoding: 'utf8'}).status, 0)
      await writeFile(config, (await readFile(config, 'utf8')) + trailing)
      assert.equal(spawnSync(process.execPath, [resolve('scripts/register-mcp.mjs'), '--config', config, '--remove', '--apply'], {encoding: 'utf8'}).status, 0)
      const after = await readFile(config, 'utf8')
      assert.ok(after.includes('# Keep this unrelated reminder'))
      validToml(after)
    }
  } finally { await rm(dir, {recursive: true, force: true}) }
})

test('CLI validates installed entry and installs only the requested read skill', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-skill-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  const run = (...args) => spawnSync(process.execPath, [resolve('scripts/register-mcp.mjs'), ...args], {encoding:'utf8'})
  const missing = run('--config', join(dir, 'config.json'), '--mcp-entry', join(dir, 'missing.js'), '--ipc-path', '/socket')
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /--mcp-entry.*missing/)
  const destination = join(dir, 't3-usage-monitor-read', 'SKILL.md')
  const dryRun = run('--install-skill', dir, '--dry-run')
  assert.equal(dryRun.status, 0)
  await assert.rejects(readFile(destination), {code:'ENOENT'})
  const applied = run('--install-skill', dir, '--apply')
  assert.equal(applied.status, 0)
  assert.match(applied.stdout, /fresh session/)
  assert.equal(await readFile(destination, 'utf8'), await readFile('skills/t3-usage-monitor-read/SKILL.md', 'utf8'))
  assert.equal(run('--install-skill', dir, '--apply').status, 0)
  await writeFile(destination, 'custom')
  assert.equal(run('--install-skill', dir, '--apply').status, 1)
  assert.equal(await readFile(destination, 'utf8'), 'custom')
})

test('diagnostics probe the live local adapter, respect grants and never report credentials', {timeout:15000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-probe-'))
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\probe-' + randomUUID() : join(dir, 'probe.sock')
  const token = randomUUID(), tokenFile = join(dir, 'token')
  await writeFile(tokenFile, token + '\n')
  const permissions = {scopes:['quota:read'], allowedOperations:['quotas'], allowedEnvironments:['local']}
  const server = createIpcServer({socketPath, readerGrants:new Map([[token, permissions]])})
  t.after(async () => { await server.close(); await rm(dir, {recursive:true, force:true}) })
  await server.start()
  const state = buildContractFixture()
  state.generatedAt = new Date().toISOString()
  state.expiresAt = new Date(Date.now() + 60_000).toISOString()
  for (const account of state.accounts) {
    for (const row of [account, ...account.groups.flatMap(group => group.windows)]) {
      row.checkedAt = state.generatedAt
      row.validUntil = state.expiresAt
      delete row.resetsAt
    }
  }
  server.setAuthoritativeSnapshot(state)
  async function diagnose(file) {
    const options = file ? ['--ipc-path', socketPath, '--read-token-file', tokenFile] : []
    const {stdout, stderr} = await promisify(execFile)(process.execPath,
      [resolve('scripts/register-mcp.mjs'), '--diagnose', ...options], {
        windowsHide:true, timeout:6500, env:file ? {} : {T3_UM_IPC_PATH:socketPath, T3_UM_READ_TOKEN:token}})
    for (const sensitive of [token, dir, socketPath, 'Studio']) assert.ok(!(stdout + stderr).includes(sensitive))
    return JSON.parse(stdout)
  }
  for (const file of [true, false]) {
    const report = await diagnose(file)
    assert.equal(report.protocolVersion, '2025-11-25')
    assert.equal(report.toolCount, 1)
    assert.deepEqual(report.toolNames, ['get_provider_limits'])
    assert.equal(report.source, 'online')
    assert.equal(report.freshness, 'fresh')
    assert.equal(report.newSessionRequired, true)
  }
  await server.close()
  const offline = await diagnose(true)
  assert.equal(offline.status, 'not_running')
  assert.equal(offline.ipcAvailable, false)
})
