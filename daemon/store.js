import * as fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import {createHash, randomBytes, randomUUID} from 'node:crypto'
import {join, resolve} from 'node:path'
import {hydrateAlertState, serializeAlertState} from '../core/alerts.js'

const digest = token => createHash('sha256').update(token).digest('hex')
const alias = /^[A-Za-z0-9_-]{1,64}$/
const scopesAllowed = new Set(['inventory:read', 'quota:read', 'advice:read', 'usage:read',
  'agents:read', 'health:read', 'display:read', 'snapshot:publish'])
const files = ['alerts-state.json', 'scheduled-alerts.json', 'grants.json', 'status.json']
const locks = ['daemon.lock', 'collector.lock', 'grants.lock']
let sid

// Apply the ACL to the empty temporary file, before writing credentials. The
// caller may have chosen an existing directory, so never rewrite its ACL.
function restrictWindows(file) {
  if (process.platform !== 'win32') return
  const options = {windowsHide:true, timeout:5000, encoding:'utf8',
    stdio:['ignore', 'pipe', 'ignore'],
    env:Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^T3_UM_/i.test(key)))}
  const system = join(process.env.SystemRoot, 'System32')
  try {
    sid ??= execFileSync(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options)
      .match(/S-1-[0-9-]+/i)?.[0]
    if (sid) execFileSync(join(system, 'icacls.exe'), [file, '/inheritance:r', '/grant:r', '*' + sid + ':F'], options)
  } catch { /* Best effort on Windows volumes without ACL support. */ }
}

function atomicWrite(io, path, value, {secret = false, exclusive = false} = {}) {
  const temp = path + '.' + randomUUID() + '.tmp'
  const fd = io.openSync(temp, 'wx', 0o600)
  try {
    try {
      if (secret) restrictWindows(temp)
      io.writeFileSync(fd, (exclusive ? value : JSON.stringify(value)) + '\n', 'utf8')
      io.fsyncSync(fd)
    } finally { io.closeSync(fd) }
    if (exclusive) io.linkSync(temp, path)
    else io.renameSync(temp, path)
  } finally {
    try { io.unlinkSync(temp) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

// Publish a complete lease atomically. Only ESRCH proves a PID is gone, and the
// reclamation guard protects the comparison and unlink from competing claimants.
export function acquireExclusiveLock(path, {io = fs, retries = 0, busy = 'Companion state is busy'} = {}) {
  const lease = JSON.stringify({pid:process.pid, id:randomUUID()})
  const read = () => {
    try { return io.readFileSync(path, 'utf8') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  function claim() {
    try {
      atomicWrite(io, path, lease, {exclusive:true})
      return true
    } catch (error) { if (error.code !== 'EEXIST') throw error }
    const previous = read()
    if (previous === undefined) return false
    let owner
    try { owner = JSON.parse(previous) } catch { return false }
    // Older grants.lock files contained just the PID.
    const pid = typeof owner === 'number' ? owner : owner?.pid
    if (!Number.isSafeInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0); return false }
    catch (error) { if (error.code !== 'ESRCH') return false }
    const release = acquireExclusiveLock(path + '.reclaim', {io, busy})
    try {
      if (read() !== previous) return false
      io.unlinkSync(path)
      try { atomicWrite(io, path, lease, {exclusive:true}); return true }
      catch (error) { if (error.code !== 'EEXIST') throw error; return false }
    } finally { release() }
  }
  for (let attempt = 0; ; attempt++) {
    try {
      if (claim()) return () => { if (read()?.trim() === lease) io.unlinkSync(path) }
    } catch (error) { if (error.code !== 'EBUSY') throw error }
    if (attempt >= retries) throw Object.assign(new Error(busy), {code:'EBUSY'})
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(5 * 2**attempt, 50))
  }
}

function metadata({grantId, role, scopes, allowedEnvironments, createdAt, expiresAt, revoked}) {
  return {grantId, role, scopes, allowedEnvironments, createdAt, expiresAt, revoked}
}

const active = grant => !grant.revoked && (grant.expiresAt === null || Date.parse(grant.expiresAt) > Date.now())

export function createStateStore({stateDir, fsImpl:io = fs} = {}) {
  if (!stateDir) throw new Error('Missing state directory')
  const directory = resolve(stateDir)
  io.mkdirSync(directory, {recursive:true, mode:0o700})
  if (!io.lstatSync(directory).isDirectory()) throw new Error('Expected a state directory')
  function read(name, fallback) {
    const path = join(directory, name)
    try {
      if (!io.lstatSync(path).isFile()) throw new Error('Invalid state file')
      return JSON.parse(io.readFileSync(path, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return fallback
      throw new Error('Unable to read companion state')
    }
  }
  const write = (name, value) => atomicWrite(io, join(directory, name), value, {secret:name === 'grants.json'})
  const grants = () => read('grants.json', [])
  function mutateGrants(update) {
    const release = acquireExclusiveLock(join(directory, 'grants.lock'), {io, retries:24})
    try {
      const records = grants()
      const result = update(records)
      write('grants.json', records)
      return result
    } finally { release() }
  }
  function issueGrant({role, scopes, allowedEnvironments, expiresAt = null, out} = {}) {
    if (!['reader', 'mcp', 'publisher'].includes(role) ||
        !Array.isArray(scopes) || !scopes.length || !scopes.every(scope => scopesAllowed.has(scope)) ||
        (role === 'publisher' ? scopes.length !== 1 || scopes[0] !== 'snapshot:publish' : scopes.includes('snapshot:publish')) ||
        !Array.isArray(allowedEnvironments) || !allowedEnvironments.length ||
        !allowedEnvironments.every(env => typeof env === 'string' && alias.test(env)) ||
        (expiresAt !== null && !(Date.parse(expiresAt) > Date.now()))) throw new Error('Invalid grant')
    const token = randomBytes(32).toString('base64url')
    const grant = {grantId:randomUUID(), role, scopes:[...new Set(scopes)],
      allowedEnvironments:[...new Set(allowedEnvironments)], createdAt:new Date().toISOString(), expiresAt, revoked:false}
    mutateGrants(records => records.push({...grant, digest:digest(token)}))
    if (!out) return {...grant, token}
    try {
      const path = resolve(out)
      if ([...files, ...locks].some(name => join(directory, name).toLowerCase() === path.toLowerCase()))
        throw new Error('Reserved state file')
      atomicWrite(io, path, token, {secret:true, exclusive:true})
      return grant
    } catch (error) {
      revokeGrant(grant.grantId)
      throw error
    }
  }
  function lookupGrant(token, role = 'reader') {
    if (typeof token !== 'string' || !token) return null
    const hash = digest(token)
    const grant = grants().find(row => row.digest === hash && active(row) &&
      (row.role === role || (role === 'reader' && row.role === 'mcp')))
    if (!grant) return null
    const {scopes, allowedEnvironments} = grant
    return {scopes, allowedEnvironments, allowSnapshot:scopes.includes('display:read'),
      allowHistory:scopes.includes('usage:read'), allowAgents:false, allowAccountNames:false}
  }
  function revokeGrant(id) {
    return mutateGrants(records => {
      let count = 0
      for (const record of records) if (!record.revoked && (id === null || record.grantId === id)) {
        record.revoked = true
        delete record.digest
        count++
      }
      return count
    })
  }
  function status() {
    const info = read('status.json', {})
    let running = false
    if (Number.isSafeInteger(info.pid) && info.pid > 0) {
      try { process.kill(info.pid, 0); running = true } catch (error) { running = error.code === 'EPERM' }
    }
    return {running, enabledModules:running ? info.enabledModules : [],
      alertJournalCount:loadAlertState().log.length, activeGrants:grants().filter(active).length}
  }
  const loadAlertState = () => hydrateAlertState(read('alerts-state.json', null))
  return {
    loadAlertState,
    saveAlertState:state => write('alerts-state.json', serializeAlertState(state)),
    loadScheduledAlerts:() => read('scheduled-alerts.json', []),
    saveScheduledAlerts:records => write('scheduled-alerts.json', records),
    issueGrant, listGrants:() => grants().map(metadata), lookupGrant, revokeGrant,
    revokeAllGrants:() => revokeGrant(null),
    status, setStatus:enabledModules => write('status.json', enabledModules ? {pid:process.pid, enabledModules} : {}),
    cleanup() {
      // Restrict uninstall to the daemon's own files, never recurse into stateDir.
      const releases = []
      try {
        for (const name of locks) releases.push(acquireExclusiveLock(join(directory, name),
          {io, retries:name === 'grants.lock' ? 24 : 0, busy:'Stop the companion before cleanup'}))
        if (status().running) throw new Error('Stop the companion before cleanup')
        for (const name of files) {
          try { io.unlinkSync(join(directory, name)) } catch (error) { if (error.code !== 'ENOENT') throw error }
        }
      } finally { for (const release of releases.reverse()) release() }
    },
  }
}
