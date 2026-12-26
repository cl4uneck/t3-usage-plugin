import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {spawnSync} from 'node:child_process'
import {buildMcpRegistration, detectRegistrationConflict, applyRegistration, removeRegistration, diagnoseRegistration} from '../scripts/register-mcp.mjs'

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
    const run = spawnSync(process.execPath, [resolve('scripts/register-mcp.mjs'), '--config', config, '--mcp-entry', '/adapter.mjs', '--ipc-path', '/socket', '--dry-run'], {encoding: 'utf8'})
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
