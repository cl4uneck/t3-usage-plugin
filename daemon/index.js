import {realpathSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {parseArgs} from 'node:util'
import {createAlertState, evaluateAlerts, recordDeliveryResult, clearAlertJournal, plannedAlerts,
  getNextEvaluationTime, restoredAlertRows, alertEventKey} from '../core/alerts.js'
import {projectAlertRows, projectObsSnapshot, querySnapshot, toContractResponse} from '../core/projection.js'
import {createIpcServer} from './ipc.js'
import {createNotifier} from './notify.js'
import {createCollector, createJsonFileSource} from './collector.js'
import {acquireExclusiveLock, createStateStore} from './store.js'
import {createRestServer} from './rest.js'
import {createMcpServer} from './mcp.js'
import {createObsServer} from './obs.js'
import {createLanServer} from './lan.js'

function displaySnapshot(snapshot) {
  const {environment} = snapshot
  const result = querySnapshot(snapshot, {environment}, {
    scopes:['display:read'], allowedEnvironments:[environment], allowSnapshot:true,
  })
  if (!result.ok) throw new Error('Invalid snapshot environment')
  return toContractResponse(result)
}

function notice(group) {
  const descriptions = {
    warn:'Low quota', critical:'Critical quota', 'pre-reset':'Reset approaching',
    'pre-reset-summary':'Reset approaching', 'expected-reset':'Expected reset time reached',
    'confirmed-recovery':'Quota recovered',
  }
  const body = group.events.map(event => descriptions[event.eventType] +
    (event.remaining == null ? '' : ' (' + Math.round(event.remaining) + '% left)'))
  return {accountKey:group.accountKey ?? JSON.stringify([group.environmentId, group.instanceId, group.loginGen]),
    eventKey:group.events.map(event => event.key).join('|'),
    title:'T3 Usage Monitor', body:[...new Set(body)].join(' · ')}
}

export function createCompanionDaemon(options = {}) {
  const {enableIpc = false, enableRest = false, enableObs = false, enableLan = false,
    enablePopoutView = false, enableSystemNotify = false, enableCollector = false, enablePiKiosk = false,
    alertConfig = {}, now = Date.now, stateDir} = options
  const store = stateDir ? createStateStore({stateDir}) : null
  const systemNotify = enableSystemNotify === true && alertConfig.systemNotify !== false
  const config = {...alertConfig, systemNotify}
  const notifier = createNotifier({now, ...options.notifier, enabled:systemNotify})
  let snapshot = null
  let alerts = createAlertState()
  let plans = new Map()
  let timer, piKiosk = null
  let generation = 0
  let endpoints = null
  let running = false
  let releaseDaemon
  const bridges = new Set()
  const deliveries = new Set()
  const sessions = new Set()
  const current = () => snapshot && options.now ? {...snapshot, now:now()} : snapshot
  const read = environment => snapshot?.environment === environment ? current() : null
  const displayRead = environment => snapshot && snapshot.environment === environment ?
    projectObsSnapshot(snapshot, {environment, now:now()}) : null

  // Even without a listening socket use one version/validation path. Only
  // explicitly enabled IPC exposes this state to other processes.
  const ipcOptions = enableIpc === true ? {...options.ipc} : {readerGrants:new Map()}
  if (store && enableIpc === true) {
    if (!ipcOptions.readToken) ipcOptions.readerGrants ??= token => store.lookupGrant(token)
    ipcOptions.publisherGrants ??= token => store.lookupGrant(token, 'publisher')
  }
  const pipeline = createIpcServer({...ipcOptions, requireNormalized:true})
  const ipc = enableIpc === true ? pipeline : null
  const rest = enableRest === true ? createRestServer({port:options.restPort, ...options.rest, getSnapshot:read,
    getHealthState:read, enablePopoutView:enablePopoutView === true}) : null
  const lan = enableLan === true ? createLanServer({now, ...options.lan}) : null
  const widget = enableObs === true ? createObsServer({...options.obs, getSnapshot:displayRead}) : null
  const obs = widget && {
    address:widget.address,
    listSessions: () => widget.listSessions(),
    createSession(settings) {
      const session = widget.createSession(settings)
      sessions.add(session.sessionId)
      return session
    },
    revokeSession(id) {
      sessions.delete(id)
      return widget.revokeSession(id)
    },
  }
  const collector = enableCollector === true ? createCollector({
    lockPath:stateDir && join(stateDir, 'collector.lock'), ...options.collector, enabled:true,
    async onSnapshot(batch) {
      const currentGeneration = generation
      const next = options.collector?.toSnapshot ? await options.collector.toSnapshot(batch)
        : batch.sources.length === 1 ? batch.sources[0].reading : null
      if (!running || currentGeneration !== generation || !next) return
      // Re-reading an unchanged file is not a new measurement.
      pipeline.setAuthoritativeSnapshot(next, {source:'collector', allowUnchanged:true})
    },
    async onOffline(info) {
      if (running) pipeline.markOffline()
      await options.collector?.onOffline?.(info)
    },
  }) : null

  function track(job) {
    deliveries.add(job)
    job.then(() => deliveries.delete(job), () => {
      deliveries.delete(job)
      options.onError?.(new Error('Unable to persist notification state'))
    })
  }
  function syncJournal() {
    if (store && alerts.log.length && !store.loadAlertState().log.length) alerts = clearAlertJournal(alerts)
  }
  function record(events, {delivered, reason}) {
    syncJournal()
    for (const event of events)
      alerts = recordDeliveryResult(alerts, event.key, delivered ? 'delivered' : 'failed', reason)
    store?.saveAlertState(alerts)
  }
  function deliver(group) {
    const currentGeneration = generation
    track(notifier.send(notice(group)).then(result => {
      if (generation === currentGeneration) record(group.events, result)
    }))
  }

  function persistPlans() {
    store?.saveScheduledAlerts([...plans.values()])
  }
  function reconcilePlans(rows, at) {
    const next = new Map(plannedAlerts(alerts, rows, config).filter(plan => plan.at > at)
      .map(plan => [plan.key, plan]))
    const cancelled = new Set()
    for (const old of plans.values()) {
      const plan = next.get(old.key)
      if (old.at > at && (!plan?.systemNotify || plan.at !== old.at) &&
          ['os-scheduled', 'pending'].includes(old.deliveryMode)) cancelled.add(old.accountKey)
    }
    for (const account of cancelled) track(notifier.cancelOsScheduled(account))
    for (const [key, plan] of next) {
      const old = plans.get(key)
      if (!cancelled.has(plan.accountKey) && old?.at === plan.at && old.systemNotify === plan.systemNotify) {
        next.set(key, old)
        continue
      }
      plan.deliveryMode = plan.systemNotify ? 'in-process' : 'none'
      if (!plan.systemNotify || !notifier.canSchedule) continue
      plan.deliveryMode = 'pending'
      const message = notice({accountKey:plan.accountKey, events:[plan]})
      track(notifier.schedule(message, plan.at - at, {osOnly:true}).then(result => {
        if (plans.get(key) !== plan) return
        plan.deliveryMode = result.delivered ? 'os-scheduled' : 'in-process'
        persistPlans()
      }))
    }
    plans = next
    persistPlans()
  }

  function evaluate() {
    clearTimeout(timer)
    const at = now()
    const rows = snapshot ? projectAlertRows(snapshot, {now:at}) : restoredAlertRows(alerts)
    syncJournal()
    const result = evaluateAlerts(alerts, rows, config, at)
    alerts = result.state
    store?.saveAlertState(alerts)
    for (const group of result.groupedNotifications) {
      if (!group.systemNotify) continue
      const events = []
      for (const event of group.events) {
        const keys = event.offsets?.map(offset => alertEventKey({...event, eventType:'pre-reset', offset})) ?? [event.key]
        if (keys.some(key => plans.get(key)?.deliveryMode === 'os-scheduled'))
          record([event], {delivered:true})
        else events.push(event)
      }
      if (events.length) deliver({...group, events})
    }
    reconcilePlans(rows, at)
    const due = getNextEvaluationTime(alerts, rows, config, at)
    // Use a short upper bound so wall-clock jumps and resume from sleep are
    // reconciled even on hosts whose timer clock pauses while suspended.
    if (due !== null) timer = setTimeout(() => {
      if (!running) return
      try { evaluate() } catch { options.onError?.(new Error('Unable to evaluate alerts')) }
    }, Math.max(1, Math.min(30_000, due - at)))
  }

  pipeline.on('changed', () => {
    if (!running) return
    const state = pipeline.getState()
    const previous = snapshot
    snapshot = state.snapshot
    if (snapshot && state.publisherStatus !== 'connected') snapshot.source = 'disconnected'
    const next = current()
    const display = next && displaySnapshot(next)
    if (previous && previous.environment !== next?.environment) rest?.publishEvent({...previous, kind:'offline'})
    if (next) rest?.publishEvent({...next, kind:display.meta.source !== 'online' ? 'offline' :
      next.resync ? 'resync' : 'changed'})
    widget?.publish()
    lan?.publishSnapshot(display)
    piKiosk?.publish?.()
    if (next) evaluate()
  })

  function publishSnapshot(value) {
    if (!running) throw new Error('Companion is stopped')
    pipeline.setAuthoritativeSnapshot(value, {source:'collector'})
  }

  function createMcpBridge({permissions, getPermissions, input, output, protocolVersion} = {}) {
    if (!running) throw new Error('Companion is stopped')
    const profile = structuredClone(permissions)
    const bridge = createMcpServer({input, output, protocolVersion,
      getSnapshot:read, getPermissions:getPermissions ?? (() => profile)})
    bridges.add(bridge)
    bridge.closed.then(() => bridges.delete(bridge))
    return bridge
  }

  async function reset(revoke) {
    clearTimeout(timer)
    snapshot = null
    for (const bridge of bridges) {
      bridge.revoke()
      bridge.close()
    }
    bridges.clear()
    const stopped = collector?.stop()
    if (revoke) {
      generation++
      if (systemNotify || plans.size) await notifier.cleanupAll()
      alerts = createAlertState()
      plans.clear()
      store?.saveAlertState(alerts)
      persistPlans()
    }
    await Promise.all([stopped, ...deliveries])
    if (!revoke) {
      generation++
      notifier.cancelScheduled(undefined, {preserveOs:true})
      alerts = createAlertState()
      plans.clear()
    }
  }

  async function revokeAllAccess() {
    const stopped = reset(true)
    store?.revokeAllGrants()
    rest?.revokeAll()
    for (const id of sessions) obs.revokeSession(id)
    lan?.revokeAllDevices()
    lan?.publishSnapshot(null)
    piKiosk?.revokeAll?.()
    const credentials = pipeline.revokeAccess()
    await stopped
    return ipc ? credentials : undefined
  }

  async function shutdown() {
    const active = running
    running = false
    endpoints = null
    sessions.clear()
    try {
      await Promise.all([reset(false), pipeline.close(), rest?.close(), widget?.close(), lan?.close(), piKiosk?.close?.()])
      piKiosk = null
      if (active) store?.setStatus(null)
    } finally {
      releaseDaemon?.()
      releaseDaemon = undefined
    }
  }

  async function listen() {
    if (endpoints) return endpoints
    const busy = 'Companion already using this state directory'
    if (store) releaseDaemon = acquireExclusiveLock(join(stateDir, 'daemon.lock'), {busy})
    const addresses = {}
    try {
      if (store?.status().running) throw new Error(busy)
      if (rest) addresses.rest = (await rest.start()).url
      if (widget) addresses.obs = (await widget.start()).url
      if (lan) addresses.lan = await lan.start()
      if (enablePiKiosk === true) {
        const {createPiKioskServer} = await import('./pi.js')
        if (typeof createPiKioskServer !== 'function') throw new Error('Pi kiosk unavailable')
        piKiosk = createPiKioskServer({...options.piKiosk, getSnapshot:displayRead, now})
        addresses.piKiosk = (await piKiosk.start()).url
      }
      if (ipc) {
        await ipc.start()
        addresses.ipc = ipc.socketPath
      }
      if (store) {
        alerts = store.loadAlertState()
        plans = new Map(store.loadScheduledAlerts().map(plan => [plan.key, plan]))
      }
      running = true
      if (plans.size || Object.keys(alerts.windows).length) evaluate()
      collector?.start()
      const enabled = Object.keys(addresses)
      if (collector) enabled.push('collector')
      if (systemNotify) enabled.push('notify')
      if (rest && enablePopoutView) enabled.push('popout')
      store?.setStatus(enabled)
      endpoints = Object.freeze(addresses)
      return endpoints
    } catch (error) {
      await shutdown()
      throw error
    }
  }

  let lifecycle = Promise.resolve()
  function enqueue(action) {
    const result = lifecycle.then(action)
    lifecycle = result.catch(() => {})
    return result
  }
  return {
    ipc, rest, obs, lan, collector, createMcpBridge, publishSnapshot, revokeAllAccess,
    get piKiosk() { return piKiosk },
    getSnapshot:() => structuredClone(current()),
    getAlertState:() => { syncJournal(); return structuredClone(alerts) },
    start:() => enqueue(listen), stop:() => enqueue(shutdown),
  }
}

const help = `Usage: node daemon/index.js [command] [options]
All listeners, collection and notifications are disabled by default.
  start [--ipc] [--rest] [--rest-port <n>] [--popout] [--obs] [--pi-kiosk]
        [--lan] [--lan-cert <path> --lan-key <path>] [--lan-origin <https-url>]
        [--notify] [--collector --source-file <path>]
  status
  notify-test
  alerts [--list | --clear]
  grants [--list | --issue <reader|mcp|publisher> --env <name> --scopes <csv> [--out <file>]
          | --revoke <id> | --revoke-all]
  cleanup
All commands accept --state-dir <dir>, --json and --help. Start is the default.
Use quota:read, advice:read or inventory:read for readers and snapshot:publish for publishers.
Use --out for a new private token file. Otherwise issuance prints the token once.
IPC uses local grants or T3_UM_PUBLISH_TOKEN and T3_UM_READ_TOKEN. T3_UM_IPC_PATH is optional.
Pi kiosk requires T3_UM_PI_TOKEN. LAN requires TLS or T3_UM_TRUSTED_TUNNEL=1 on loopback.
The collector reads a local bridge file and requires measured timestamps.`

async function main(args, env) {
  const string = ['state-dir', 'rest-port', 'lan-cert', 'lan-key', 'lan-origin', 'source-file', 'issue',
    'env', 'scopes', 'out', 'revoke']
  const flags = ['help', 'json', 'ipc', 'rest', 'popout', 'obs', 'lan', 'pi-kiosk', 'notify', 'collector',
    'list', 'clear', 'revoke-all']
  const {values:v, positionals} = parseArgs({args, allowPositionals:true,
    options:Object.fromEntries([...string, ...flags].map(key => [key, {type:string.includes(key) ? 'string' : 'boolean'}]))})
  if (v.help) return console.log(help)
  const [command = 'start'] = positionals
  const commands = {
    start:['ipc', 'rest', 'rest-port', 'popout', 'obs', 'lan', 'lan-cert', 'lan-key', 'lan-origin', 'pi-kiosk',
      'notify', 'collector', 'source-file'],
    status:[], 'notify-test':[], alerts:['list', 'clear'], cleanup:[],
    grants:['list', 'issue', 'env', 'scopes', 'out', 'revoke', 'revoke-all'],
  }
  if (positionals.length > 1 || !Object.hasOwn(commands, command) ||
      Object.keys(v).some(key => !['json', 'state-dir', ...commands[command]].includes(key)) ||
      ['list', 'clear', 'issue', 'revoke', 'revoke-all'].filter(key => Object.hasOwn(v, key)).length > 1 ||
      string.some(key => v[key] !== undefined && !v[key].trim())) {
    process.exitCode = 2
    return console.error(help)
  }
  const stateDir = v['state-dir'] ?? env.T3_UM_STATE_DIR ?? join(homedir(), '.t3-usage-monitor')
  const store = createStateStore({stateDir})
  const print = value => console.log(JSON.stringify(value, null, v.json ? 0 : 2))
  if (command === 'status') return print(store.status())
  if (command === 'notify-test') return print(await createNotifier({enabled:true}).testNotification())
  if (command === 'alerts') {
    const state = store.loadAlertState()
    if (!v.clear) return print(state.log)
    store.saveAlertState(clearAlertJournal(state))
    return print({cleared:state.log.length})
  }
  if (command === 'grants') {
    if (v.issue) {
      const grant = store.issueGrant({role:v.issue, allowedEnvironments:[v.env ?? 'local'],
        scopes:v.scopes?.split(',').map(scope => scope.trim()) ??
          [v.issue === 'publisher' ? 'snapshot:publish' : 'quota:read'], out:v.out})
      if (!v.out) console.error('Keep this bearer token private. It will only be shown once.')
      return print(grant)
    }
    if (v.revoke) return print({revoked:store.revokeGrant(v.revoke)})
    if (v['revoke-all']) return print({revoked:store.revokeAllGrants()})
    return print(store.listGrants())
  }
  if (command === 'cleanup') {
    if (store.status().running) {
      process.exitCode = 1
      return console.error('Stop the companion before cleanup.')
    }
    const scheduled = store.loadScheduledAlerts()
    const revoked = store.revokeAllGrants()
    if (scheduled.some(row => ['os-scheduled', 'pending'].includes(row.deliveryMode))) {
      const notifier = createNotifier()
      for (const key of new Set(scheduled.map(row => row.accountKey))) {
        if (!(await notifier.cancelOsScheduled(key)).delivered) {
          process.exitCode = 1
          return console.error('Unable to cancel scheduled notifications. Retry cleanup on the original host.')
        }
      }
    }
    store.cleanup()
    return print({cleaned:true, revoked})
  }
  if (v.collector && !v['source-file']) throw new Error('Missing local source')
  const restPort = v['rest-port'] === undefined ? 0 : Number(v['rest-port'])
  const daemon = createCompanionDaemon({
    stateDir, enableIpc:v.ipc, enableRest:v.rest || v.popout, enablePopoutView:v.popout, restPort,
    enableObs:v.obs, enableLan:v.lan, enablePiKiosk:v['pi-kiosk'], enableSystemNotify:v.notify,
    enableCollector:v.collector,
    collector:v.collector ? {sources:[createJsonFileSource({filePath:v['source-file']})]} : undefined,
    ipc:{socketPath:env.T3_UM_IPC_PATH, publishToken:env.T3_UM_PUBLISH_TOKEN, readToken:env.T3_UM_READ_TOKEN},
    piKiosk:{token:env.T3_UM_PI_TOKEN},
    lan:{trustedTunnel:env.T3_UM_TRUSTED_TUNNEL === '1', tlsCertPath:v['lan-cert'],
      tlsKeyPath:v['lan-key'], publicOrigin:v['lan-origin']},
  })
  const stop = () => daemon.stop().catch(() => { process.exitCode = 1 })
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const endpoints = await daemon.start()
  const {ipc, ...urls} = endpoints
  if (v.json) return print({...store.status(), endpoints:urls})
  if (ipc) console.log('IPC ready')
  for (const [name, url] of Object.entries(urls)) console.log(name.toUpperCase() + ' ' + url)
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2), process.env).catch(error => {
    console.error('Unable to complete the companion command. Check the settings and --help.')
    process.exitCode = error.code?.startsWith('ERR_PARSE_ARGS') ? 2 : 1
  })
}
