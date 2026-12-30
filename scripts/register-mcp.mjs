import { realpathSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaults = ['quotas', 'resets', 'recommendations', 'budget']
const copy = value => structuredClone(value)
const equal = (a, b) => {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => equal(v, b[i]))
  const ak = Object.keys(a).sort(), bk = Object.keys(b).sort()
  return ak.length === bk.length && ak.every((key, i) => key === bk[i] && equal(a[key], b[key]))
}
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

// Parse values without evaluating configuration text. The scanner also accepts values
// in unrelated Codex sections so that editing never requires rewriting those sections.
function tomlValue(source) {
  let i = 0
  const fail = () => { throw new Error('Invalid TOML configuration') }
  const space = () => {
    while (i < source.length) {
      if (/\s/.test(source[i])) i++
      else if (source[i] === '#') { while (i < source.length && source[i] !== '\n') i++ }
      else break
    }
  }
  const string = () => {
    const quote = source[i++]
    const multiline = source.slice(i, i + 2) === quote.repeat(2)
    if (multiline) i += 2
    let out = ''
    while (i < source.length) {
      const c = source[i++]
      if (c === quote) {
        if (!multiline) return out
        if (source.slice(i, i + 2) === quote.repeat(2)) { i += 2; return out }
        out += c; continue
      }
      if (c === '\\' && quote === '"') {
        const esc = source[i++]
        const simple = {'"': '"', '\\': '\\', b: '\b', t: '\t', n: '\n', f: '\f', r: '\r'}
        if (multiline && /\s/.test(esc ?? '')) { while (/\s/.test(source[i] ?? '') && i < source.length) i++ }
        else if (Object.hasOwn(simple, esc)) out += simple[esc]
        else if (esc === 'u' || esc === 'U') {
          const length = esc === 'u' ? 4 : 8
          const hex = source.slice(i, i + length)
          if (!new RegExp(`^[0-9a-fA-F]{${length}}$`).test(hex)) fail()
          const code = parseInt(hex, 16)
          if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) fail()
          out += String.fromCodePoint(code); i += length
        } else fail()
      } else { if (!multiline && (c === '\n' || c === '\r')) fail(); out += c }
    }
    fail()
  }
  const key = () => {
    space()
    if (source[i] === '"' || source[i] === "'") return string()
    const match = /^[A-Za-z0-9_-]+/.exec(source.slice(i))
    if (!match) fail()
    i += match[0].length; return match[0]
  }
  const value = () => {
    space()
    if (source[i] === '"' || source[i] === "'") return string()
    if (source[i] === '[') {
      i++; const result = []; space()
      while (source[i] !== ']') {
        result.push(value()); space()
        if (source[i] === ',') { i++; space(); if (source[i] === ']') break }
        else if (source[i] !== ']') fail()
      }
      i++; return result
    }
    if (source[i] === '{') {
      i++; const result = {}; space()
      while (source[i] !== '}') {
        const k = key(); space(); if (source[i++] !== '=') fail()
        if (Object.hasOwn(result, k)) fail()
        Object.defineProperty(result, k, {value: value(), enumerable: true, writable: true, configurable: true}); space()
        if (source[i] === ',') { i++; space(); if (source[i] === '}') fail() }
        else if (source[i] !== '}') fail()
      }
      i++; return result
    }
    const match = /^[^\s,\]}#]+/.exec(source.slice(i))
    if (!match) fail()
    i += match[0].length
    if (match[0] === 'true') return true
    if (match[0] === 'false') return false
    if (/^[+-]?(?:\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?|inf|nan)$/.test(match[0]) || /^\d{4}-\d\d-\d\d/.test(match[0])) return match[0]
    fail()
  }
  const result = value(); space()
  if (i < source.length && source[i] !== '#') fail()
  return result
}

function tomlKeys(source) {
  const keys = []
  const re = /\s*(?:([A-Za-z0-9_-]+)|("(?:[^"\\]|\\.)*")|('(?:[^']*)'))\s*(\.|$)/gy
  let match
  while ((match = re.exec(source))) {
    keys.push(match[1] ?? tomlValue(match[2] ?? match[3]))
    if (!match[4]) return keys
  }
  throw new Error('Invalid TOML configuration')
}

export function parseTomlRegistration(text) {
  const config = {mcpServers: {}}
  const sections = []
  let section = [], current = null, offset = 0
  const seen = new Set()
  let unmanagedForm = false
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  for (let index = 0; index < lines.length; index++) {
    let line = lines[index]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) { offset += line.length; continue }
    if (trimmed.startsWith('[')) {
      const arrayTable = trimmed.startsWith('[[')
      const opening = arrayTable ? 2 : 1
      let quote = null, escaped = false, end = -1
      for (let i = opening; i < trimmed.length; i++) {
        const c = trimmed[i]
        if (quote) {
          if (escaped) escaped = false
          else if (quote === '"' && c === '\\') escaped = true
          else if (c === quote) quote = null
        } else if (c === '"' || c === "'") quote = c
        else if (c === ']') { end = i; break }
      }
      const closing = arrayTable ? ']]' : ']'
      if (end < 0 || !trimmed.slice(end).startsWith(closing) || !/^\s*(?:#.*)?$/.test(trimmed.slice(end + closing.length))) throw new Error('Invalid TOML configuration')
      section = tomlKeys(trimmed.slice(opening, end))
      if (arrayTable) for (const id of seen) {
        const keys = JSON.parse(id)
        if (section.every((key, i) => keys[i] === key) && keys.length > section.length) seen.delete(id)
      }
      if (arrayTable && section[0] === 'mcp_servers' && section[1] === 't3-usage-monitor') throw new Error('Invalid TOML configuration')
      const id = JSON.stringify(section)
      if (!arrayTable && seen.has(id)) throw new Error('Invalid TOML configuration')
      if (!arrayTable) seen.add(id)
      if (current) {
        current.end = offset
        if (current.keys[0] === 'mcp_servers' && current.keys[1] === 't3-usage-monitor') {
          const trailing = /(?:(?<=\n)|^)(?:[ \t]*(?:#.*)?\r?\n)+$/.exec(text.slice(current.start, offset))
          if (trailing) current.end = current.start + trailing.index
        }
      }
      current = {keys: section, start: offset, end: text.length}; sections.push(current)
      offset += line.length; continue
    }
    const match = /^\s*((?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*'))*)\s*=\s*(.*)$/.exec(line.trimEnd())
    if (!match) throw new Error('Invalid TOML configuration')
    const keys = tomlKeys(match[1]); let val, valueText = match[2]
    while (true) {
      try { val = tomlValue(valueText); break } catch (error) {
        if (index + 1 >= lines.length) throw error
        line += lines[++index]
        valueText += '\n' + lines[index].replace(/\r?\n$/, '')
      }
    }
    const path = [...section, ...keys]
    if (path.length === 1 && path[0] === 'mcp_servers') unmanagedForm = true
    let registrationPath = path
    let registrationValue = val
    if (path.length === 1 && path[0] === 'mcp_servers' && val && typeof val === 'object' && Object.hasOwn(val, 't3-usage-monitor')) {
      registrationPath = ['mcp_servers', 't3-usage-monitor']
      registrationValue = val['t3-usage-monitor']
    }
    if (registrationPath[0] === 'mcp_servers' && registrationPath[1] === 't3-usage-monitor') {
      if (!(section[0] === 'mcp_servers' && section[1] === 't3-usage-monitor' && keys.length === 1)) unmanagedForm = true
      const subpath = registrationPath.slice(2)
      if (!subpath.length) {
        if (Object.hasOwn(config.mcpServers, 't3-usage-monitor')) throw new Error('Invalid TOML configuration')
        config.mcpServers['t3-usage-monitor'] = registrationValue
      } else {
        let target = config.mcpServers['t3-usage-monitor'] ??= {}
        for (const key of subpath.slice(0, -1)) {
          if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error('Invalid TOML configuration')
          target = target[key] ??= {}
        }
        const key = subpath.at(-1)
        if (!target || typeof target !== 'object' || Array.isArray(target) || Object.hasOwn(target, key)) throw new Error('Invalid TOML configuration')
        Object.defineProperty(target, key, {value: registrationValue, enumerable: true, writable: true, configurable: true})
      }
    }
    offset += line.length
  }
  if (current && current.keys[0] === 'mcp_servers' && current.keys[1] === 't3-usage-monitor') {
    const trailing = /(?:(?<=\n)|^)(?:[ \t]*(?:#[^\r\n]*)?\r?\n|[ \t]*#[^\r\n]*)+$/.exec(text.slice(current.start, text.length))
    if (trailing && trailing[0].includes('#')) current.end = current.start + trailing.index
  }
  for (const item of sections) if (item.keys[0] === 'mcp_servers' && item.keys[1] === 't3-usage-monitor') config.mcpServers['t3-usage-monitor'] ??= {}
  return {config, sections, unmanagedForm}
}

export function updateTomlRegistration(text, parsed, entry) {
  const managed = parsed.sections.filter(s => s.keys[0] === 'mcp_servers' && s.keys[1] === 't3-usage-monitor')
  let result = '', cursor = 0
  for (const section of managed) {
    const between = text.slice(cursor, section.start)
    result += cursor && /^\s*$/.test(between) ? '' : between
    cursor = section.end
  }
  result += text.slice(cursor)
  if (!entry) return result
  const quote = value => JSON.stringify(value)
  const block = `[mcp_servers.t3-usage-monitor]\ncommand = ${quote(entry.command)}\nargs = [${entry.args.map(quote).join(', ')}]\n\n[mcp_servers.t3-usage-monitor.env]\n${Object.entries(entry.env).map(([key, value]) => `${key} = ${quote(value)}`).join('\n')}\n`
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  return result + (result && !result.endsWith('\n') ? newline : '') + block.replaceAll('\n', newline)
}

const reads = {
  get_provider_limits:{limit:1}, get_reset_times:{limit:1}, list_providers:{limit:1},
  list_available_accounts:{limit:1}, predict_quota_exhaustion:{limit:1}, get_usage_summary:{range:'24h', limit:1},
  recommend_provider:{role:'worker', complexity:'medium'}, check_delegation_budget:null, get_agent_usage:null,
}

// Do not execute commands from inspected configurations. Only the bundled
// adapter or the explicitly selected entry receives the IPC credential.
async function probe(entry, ipcPath, token, scopes, environment) {
  const offline = {status:'not_running', ipcAvailable:false, source:'offline', freshness:'unknown'}
  const child = spawn(process.execPath, [entry], {windowsHide:true, stdio:['pipe', 'pipe', 'ignore'],
    env:{T3_UM_IPC_PATH:ipcPath, T3_UM_READ_TOKEN:token, T3_UM_SCOPES:scopes.join(','),
      T3_UM_ENVIRONMENTS:environment}})
  const timer = setTimeout(() => child.kill(), 4500)
  child.once('error', () => child.stdout.destroy())
  child.stdin.on('error', () => {})
  let buffer = '', bytes = 0
  child.stdout.setEncoding('utf8')
  const chunks = child.stdout[Symbol.asyncIterator]()
  const send = (id, method, params) => child.stdin.write(JSON.stringify({jsonrpc:'2.0', id, method, params}) + '\n')
  async function ask(id, method, params) {
    send(id, method, params)
    for (;;) {
      while (!buffer.includes('\n')) {
        const {value, done} = await chunks.next()
        if (done || (bytes += Buffer.byteLength(value)) > 512 * 1024) throw Error()
        buffer += value
      }
      const end = buffer.indexOf('\n')
      const frame = JSON.parse(buffer.slice(0, end))
      buffer = buffer.slice(end + 1)
      if (frame.id === id) return frame.result
    }
  }
  try {
    const {protocolVersion} = await ask(1, 'initialize', {protocolVersion:'2025-11-25',
      capabilities:{}, clientInfo:{name:'monitor-diagnostics', version:'1'}})
    if (!['2025-11-25', '2026-07-28'].includes(protocolVersion)) return offline
    send(undefined, 'notifications/initialized', {})
    const {tools} = await ask(2, 'tools/list', {})
    if (!Array.isArray(tools)) return offline
    const toolNames = tools.map(tool => tool.name).filter(name => typeof name === 'string' && Object.hasOwn(reads, name))
    const result = {protocolVersion, protocol:protocolVersion, toolNames, tools:toolNames, toolCount:toolNames.length,
      status:'connected', ipcAvailable:true, source:'unknown', freshness:'unknown'}
    const name = toolNames.find(name => reads[name])
    if (!name) return result
    const response = await ask(3, 'tools/call', {name, arguments:{environment, ...reads[name]}})
    const meta = response?.structuredContent?.meta
    if (!meta) return {...result, status:'offline', source:'offline'}
    const reasons = new Set(meta.reasons)
    result.source = ['online', 'disconnected', 'unknown'].includes(meta.source) ? meta.source : 'unknown'
    result.freshness = result.source !== 'online' || reasons.has('stale') || reasons.has('reset_due') ? 'stale' :
      meta.coverage === 'unavailable' || reasons.has('unverified') ? 'unavailable' : 'fresh'
    return result
  } catch { return offline }
  finally {
    clearTimeout(timer)
    child.stdin.end()
    child.kill()
  }
}

async function installSkill(target, apply, force) {
  const directory = resolve(target, 't3-usage-monitor-read')
  const path = resolve(directory, 'SKILL.md')
  const body = await readFile(new URL('../skills/t3-usage-monitor-read/SKILL.md', import.meta.url), 'utf8')
  let existing
  try { existing = await readFile(path, 'utf8') } catch (err) { if (err.code !== 'ENOENT') throw err }
  if (existing !== undefined && existing !== body && !force) throw Error('Cannot modify a different skill without --force.')
  if (apply && existing !== body) {
    await mkdir(directory, {recursive:true})
    await writeFile(path, body, {mode:0o600, flag:force ? 'w' : 'wx'})
  }
  console.log((apply ? 'Applied' : 'Dry run') + ' skill installation. Start a fresh session to discover the skill.')
}

async function main(args) {
  const options = {apply: false, remove: false, diagnose: false, force: false}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (['--apply', '--dry-run', '--remove', '--diagnose', '--force'].includes(arg)) options[arg.slice(2).replace('-', '')] = true
    else if (['--config', '--scopes', '--mcp-entry', '--ipc-path', '--read-token-file', '--install-skill'].includes(arg) && args[i + 1] && !args[i + 1].startsWith('--')) options[arg.slice(2)] = args[++i]
    else throw new Error('Invalid argument')
  }
  if ((options.apply && options.dryrun) || (options.remove && options.diagnose)) throw new Error('Choose compatible options')
  if (options['mcp-entry'] && !(await stat(options['mcp-entry']).catch(() => null))?.isFile())
    throw new Error('Cannot modify or probe registration. The --mcp-entry file is missing.')
  if (options['install-skill']) {
    if (options.diagnose || options.remove) throw new Error('Choose compatible options')
    return installSkill(options['install-skill'], options.apply, options.force)
  }
  if (!options.config && !options.diagnose) throw new Error('Provide --config')
  const isToml = /\.toml$/i.test(options.config)
  let config, text = '', parsed, missing = false
  if (!options.config) missing = true
  else try { text = await readFile(options.config, 'utf8') } catch (error) { if (error.code !== 'ENOENT') throw error; missing = true }
  if (isToml) { parsed = parseTomlRegistration(text); config = parsed.config }
  else { try { config = missing ? {} : JSON.parse(text) } catch { throw new Error('Unable to read JSON configuration') } }
  if (!config || Array.isArray(config) || typeof config !== 'object' || (config.mcpServers != null && (typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)))) throw new Error('Invalid JSON configuration')
  if (options.diagnose) {
    const result = diagnoseRegistration(config, {expectedScopes: options.scopes ? list(options.scopes) : defaults})
    const ipcPath = options['ipc-path'] ?? process.env.T3_UM_IPC_PATH
    const token = options['read-token-file'] ? (await readFile(options['read-token-file'], 'utf8')).trim() : process.env.T3_UM_READ_TOKEN
    const entry = options['mcp-entry'] ? resolve(options['mcp-entry']) : fileURLToPath(new URL('../daemon/mcp.js', import.meta.url))
    const scopes = options.scopes ? list(options.scopes) : result.registered ? result.scopes.actual : defaults
    const environment = list(config.mcpServers?.['t3-usage-monitor']?.env?.T3_UM_ENVIRONMENTS)[0] ?? 'local'
    const live = ipcPath && token ? await probe(entry, ipcPath, token, scopes, environment) : {status:'not_checked'}
    if (live.ipcAvailable === false) result.nextSteps.unshift('Check the local IPC publisher and permission.')
    // Paths, environment values, and other configuration contents are never printed.
    console.log(JSON.stringify({registered: result.registered, stdioOnly: result.stdioOnly, missingScopes: result.scopes.missing,
      conflicts: result.conflicts, ipcAvailable: result.ipcAvailable, protocol: result.protocol, tools: result.tools,
      freshness: result.freshness, ...live, newSessionRequired:true, nextSteps: result.nextSteps}, null, 2))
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
  if (options.apply && result.action !== 'unchanged') {
    if (isToml && parsed.unmanagedForm) throw new Error('Cannot modify an inline or dotted TOML registration; edit it manually.')
    const nextText = isToml ? updateTomlRegistration(text, parsed, result.config.mcpServers?.['t3-usage-monitor']) : JSON.stringify(result.config, null, 2) + '\n'
    if (isToml) parseTomlRegistration(nextText)
    await writeFile(options.config, nextText, {encoding: 'utf8', mode: 0o600})
  }
  console.log(`${options.apply ? 'Applied' : 'Dry run'}: ${result.action}. Start a fresh session after a change.`)
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main(process.argv.slice(2)).catch(error => { console.error(error.message === 'Invalid TOML configuration' ? 'Invalid TOML configuration.' : error.message.startsWith('Cannot modify') ? error.message : 'Registration failed; check arguments and configuration.'); process.exitCode = 1 })
