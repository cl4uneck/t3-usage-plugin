import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaults = ['quotas', 'resets', 'recommendations', 'budget']
const copy = value => structuredClone(value)
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const list = value => typeof value === 'string' ? value.split(',').map(x => x.trim()).filter(Boolean) : []
const sameList = (a, b) => equal([...new Set(a)].sort(), [...new Set(b)].sort())

export function buildMcpRegistration({name = 't3-usage-monitor', mcpEntryPath, ipcPath, scopes = defaults, environments = ['local']}) {
  if (typeof name !== 'string' || !name || typeof mcpEntryPath !== 'string' || !mcpEntryPath || typeof ipcPath !== 'string' || !ipcPath) throw new Error('Name, MCP entry path and IPC path are required')
  for (const values of [scopes, environments]) if (!Array.isArray(values) || !values.length || values.some(x => typeof x !== 'string' || !/^[A-Za-z0-9_-]+$/.test(x))) throw new Error('Scopes and environments must be nonempty identifier lists')
  return {name, command: 'node', args: [mcpEntryPath], env: {T3_UM_IPC_PATH: ipcPath, T3_UM_SCOPES: scopes.join(','), T3_UM_ENVIRONMENTS: environments.join(',')}}
}

export function detectRegistrationConflict(existingConfig, entry) {
  const existing = existingConfig?.mcpServers?.[entry.name]
  if (!existing) return {conflict: false, reason: null, existing: null}
  const wanted = {command: entry.command, args: entry.args, env: entry.env}
  // Any difference, including extra environment values or transport fields, requires consent.
  const conflict = !equal(existing, wanted)
  return {conflict, reason: conflict ? 'Existing registration differs' : null, existing: copy(existing)}
}

export function applyRegistration(existingConfig, entry, {force = false} = {}) {
  const config = copy(existingConfig ?? {})
  const {conflict, existing} = detectRegistrationConflict(config, entry)
  if (conflict && !force) return {ok: false, config, action: 'conflict'}
  if (existing && !conflict) return {ok: true, config, action: 'unchanged'}
  config.mcpServers ??= {}
  const {name, ...registration} = entry
  Object.defineProperty(config.mcpServers, name, {value: copy(registration), enumerable: true, writable: true, configurable: true})
  return {ok: true, config, action: existing ? 'updated' : 'added'}
}

export function removeRegistration(existingConfig, name = 't3-usage-monitor') {
  const config = copy(existingConfig ?? {})
  if (config.mcpServers && Object.hasOwn(config.mcpServers, name)) delete config.mcpServers[name]
  return config
}

export function diagnoseRegistration(config, {ipcAvailable, expectedScopes = defaults} = {}) {
  const entry = config?.mcpServers?.['t3-usage-monitor']
  const registered = !!entry
  const stdioOnly = registered && entry.command === 'node' && Array.isArray(entry.args) && entry.args.length === 1 && !('url' in entry) && !('transport' in entry)
  const actual = list(entry?.env?.T3_UM_SCOPES)
  const missing = expectedScopes.filter(scope => !actual.includes(scope))
  const conflicts = []
  if (registered && !stdioOnly) conflicts.push('Registration is not a local stdio entry')
  if (registered && missing.length) conflicts.push('Expected scopes are missing')
  const nextSteps = []
  if (!registered) nextSteps.push('Register the server in the intended configuration scope.')
  if (conflicts.length) nextSteps.push('Review the registration and granted scopes.')
  if (ipcAvailable === false) nextSteps.push('Check the local IPC publisher and permission.')
  nextSteps.push('Start a fresh session and verify protocol compatibility, tool discovery and a permitted read.')
  return {registered, stdioOnly, scopes: {actual, expected: [...expectedScopes], missing, matches: sameList(actual, expectedScopes)}, conflicts, ipcAvailable: typeof ipcAvailable === 'boolean' ? ipcAvailable : null, protocol: 'unknown', tools: 'unknown', freshness: 'unknown', nextSteps}
}

async function main(args) {
  const options = {apply: false, remove: false, diagnose: false, force: false}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (['--apply', '--dry-run', '--remove', '--diagnose', '--force'].includes(arg)) options[arg.slice(2).replace('-', '')] = true
    else if (['--config', '--scopes', '--mcp-entry', '--ipc-path'].includes(arg) && args[i + 1] && !args[i + 1].startsWith('--')) options[arg.slice(2)] = args[++i]
    else throw new Error('Invalid argument')
  }
  if (!options.config || (options.apply && options.dryrun) || (options.remove && options.diagnose)) throw new Error('Provide --config and choose compatible options')
  let config
  try { config = JSON.parse(await readFile(options.config, 'utf8')) } catch (error) { if (error.code === 'ENOENT') config = {}; else throw new Error('Unable to read JSON configuration') }
  if (!config || Array.isArray(config) || typeof config !== 'object' || (config.mcpServers != null && (typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)))) throw new Error('Invalid JSON configuration')
  if (options.diagnose) {
    const result = diagnoseRegistration(config, {expectedScopes: options.scopes ? list(options.scopes) : defaults})
    // Paths, environment values, and other configuration contents are never printed.
    console.log(JSON.stringify({registered: result.registered, stdioOnly: result.stdioOnly, missingScopes: result.scopes.missing, conflicts: result.conflicts, ipcAvailable: result.ipcAvailable, protocol: result.protocol, tools: result.tools, freshness: result.freshness, nextSteps: result.nextSteps}, null, 2))
    return
  }
  let result
  if (options.remove) result = {ok: true, action: Object.hasOwn(config.mcpServers ?? {}, 't3-usage-monitor') ? 'removed' : 'unchanged', config: removeRegistration(config)}
  else {
    if (!options['mcp-entry'] || !options['ipc-path']) throw new Error('Provide --mcp-entry and --ipc-path')
    const entry = buildMcpRegistration({mcpEntryPath: resolve(options['mcp-entry']), ipcPath: options['ipc-path'], scopes: options.scopes ? list(options.scopes) : defaults})
    result = applyRegistration(config, entry, {force: options.force})
  }
  if (!result.ok) { console.error('Registration conflict; review the existing entry before using --force.'); process.exitCode = 1; return }
  if (options.apply && result.action !== 'unchanged') await writeFile(options.config, JSON.stringify(result.config, null, 2) + '\n', {encoding: 'utf8', mode: 0o600})
  console.log(`${options.apply ? 'Applied' : 'Dry run'}: ${result.action}. Start a fresh session after a change.`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch(() => { console.error('Registration failed; check arguments and configuration.'); process.exitCode = 1 })
