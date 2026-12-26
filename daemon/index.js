import {pathToFileURL} from 'node:url'
import {createAlertState, evaluateAlerts, recordDeliveryResult} from '../core/alerts.js'
import {querySnapshot, toContractResponse} from '../core/projection.js'
import {createIpcServer} from './ipc.js'
import {createNotifier} from './notify.js'
import {createCollector} from './collector.js'
import {createRestServer} from './rest.js'
import {createMcpServer} from './mcp.js'
import {createObsServer} from './obs.js'
import {createLanServer} from './lan.js'

const alias = /^[A-Za-z0-9_-]{1,64}$/

function displaySnapshot(snapshot) {
  const {environment} = snapshot
  const result = querySnapshot(snapshot, {environment}, {
    scopes:['display:read'], allowedEnvironments:[environment], allowSnapshot:true,
  })
  if (!result.ok) throw new Error('Invalid snapshot environment')
  return toContractResponse(result)
}

// Use the same percentages and freshness rules as the public quota projection.
function alertRows({meta, data}, snapshot) {
  if (Array.isArray(snapshot.rows)) return snapshot.rows
  return data.quotas.flatMap(row => {
    const account = snapshot.accounts.find(item => item.provider === row.provider && item.account === row.account &&
      !item.hidden && (item.environment === undefined || item.environment === meta.environment))
    if (!account || account.status !== 'enabled') return []
    return [{...row, environmentId:meta.environment, instanceId:account.instanceId ?? row.account,
      loginGen:account.loginGen, group:row.group, windowKey:row.window,
      live:meta.source === 'online' && row.quality === 'fresh'}]
  })
}

function notice(group) {
  const descriptions = {
    warn:'Low quota', critical:'Critical quota', 'pre-reset':'Reset approaching',
    'pre-reset-summary':'Reset approaching', 'expected-reset':'Expected reset time reached',
    'confirmed-recovery':'Quota recovered',
  }
  const body = group.events.map(event => descriptions[event.eventType] +
    (event.remaining == null ? '' : ' (' + Math.round(event.remaining) + '% left)'))
  return {accountKey:JSON.stringify([group.environmentId, group.instanceId, group.loginGen]),
    title:'T3 Usage Monitor', body:[...new Set(body)].join(' · ')}
}

// Only the host enables transports and grants access. Each transport's settings
// live under its own key (ipc, rest, obs, lan, collector or notifier).
export function createCompanionDaemon(options = {}) {
  const {enableIpc = false, enableRest = false, enableObs = false, enableLan = false,
    enablePopoutView = false, enableSystemNotify = false, enableCollector = false,
    alertConfig = {}, now = Date.now} = options
  let snapshot = null
  let alerts = createAlertState()
  let generation = 0
  let endpoints = null
  let running = false
  const bridges = new Set()
  const deliveries = new Set()
  const sessions = new Set()
  const read = environment => snapshot?.environment === environment ? snapshot : null
  const ipc = enableIpc === true ? createIpcServer(options.ipc) : null
  const rest = enableRest === true ? createRestServer({...options.rest, getSnapshot:read,
    getHealthState:read, enablePopoutView:enablePopoutView === true}) : null
  const lan = enableLan === true ? createLanServer(options.lan) : null
  const widget = enableObs === true ? createObsServer({...options.obs, getSnapshot:() => snapshot}) : null
  // OBS has per-session revocation. Keep only IDs, never the bearer secrets.
  const obs = widget && {
    address:widget.address,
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
  const systemNotify = enableSystemNotify === true && alertConfig.systemNotify !== false
  const notifier = createNotifier({...options.notifier, enabled:systemNotify})
  const collector = enableCollector === true ? createCollector({...options.collector, enabled:true,
    async onSnapshot(batch) {
      const current = generation
      // A single adapter can supply a normalized environment directly. Combining
      // different providers requires a host-supplied normalization policy.
      const next = options.collector?.toSnapshot ? await options.collector.toSnapshot(batch)
        : batch.sources.length === 1 ? batch.sources[0].reading : null
      if (running && current === generation && next) publishSnapshot(next)
    },
  }) : null

  function deliver(group) {
    const current = generation
    const delivery = notifier.send(notice(group)).then(({delivered, reason}) => {
      if (generation !== current) return
      for (const event of group.events)
        alerts = recordDeliveryResult(alerts, event.key, delivered ? 'delivered' : 'failed', reason)
    }).finally(() => deliveries.delete(delivery))
    deliveries.add(delivery)
  }

  function update(next, display) {
    const previous = snapshot
    snapshot = next
    if (previous && previous.environment !== next?.environment)
      rest?.publishEvent({...previous, kind:'offline'})
    if (next) rest?.publishEvent({...next, kind:display.meta.source !== 'online' ? 'offline' :
      next.resync ? 'resync' : 'changed'})
    widget?.publish()
    lan?.publishSnapshot(display)
  }

  function publishSnapshot(value) {
    if (!running) throw new Error('Companion is stopped')
    const next = structuredClone(value)
    // A publisher cannot freeze freshness checks with the fixture clock.
    delete next.now
    if (options.now) next.now = now()
    next.sequence ??= next.snapshotVersion
    if (typeof next.epoch !== 'string' || !alias.test(next.epoch) ||
        !Number.isSafeInteger(next.sequence) || next.sequence < 0)
      throw new Error('Invalid snapshot version')
    const display = displaySnapshot(next)
    const result = evaluateAlerts(alerts, alertRows(display, next), {...alertConfig, systemNotify}, now())
    alerts = result.state
    for (const group of result.groupedNotifications) if (group.systemNotify) deliver(group)
    update(next, display)
  }

  ipc?.on('changed', () => {
    if (!running) return
    const state = ipc.getState()
    if (!state.snapshot) return update(null, null)
    // The authenticated envelope owns the version, just as in the stdio client.
    const next = {...state.snapshot, epoch:String(state.epoch), sequence:state.snapshot.snapshotVersion}
    try {
      if (state.publisherStatus === 'connected') publishSnapshot(next)
      else if (snapshot) {
        const offline = {...snapshot, source:'disconnected'}
        update(offline, displaySnapshot(offline))
      }
    } catch {
      // Never keep serving the last good version as live after a bad frame.
      update(null, null)
    }
  })

  function createMcpBridge({permissions, getPermissions, input, output, protocolVersion} = {}) {
    if (!running) throw new Error('Companion is stopped')
    const profile = structuredClone(permissions)
    const bridge = createMcpServer({input, output, protocolVersion,
      getSnapshot:read, getPermissions:getPermissions ?? (() => profile)})
    bridges.add(bridge)
    bridge.closed.then(() => bridges.delete(bridge))
    return bridge
  }

  function reset() {
    generation++
    snapshot = null
    alerts = createAlertState()
    notifier.cancelScheduled()
    for (const bridge of bridges) {
      bridge.revoke()
      bridge.close()
    }
    bridges.clear()
    return Promise.all([collector?.stop(), ...deliveries])
  }

  async function revokeAllAccess() {
    const stopped = reset()
    rest?.revokeAll()
    for (const id of sessions) obs.revokeSession(id)
    lan?.revokeAllDevices()
    lan?.publishSnapshot(null)
    const credentials = ipc?.revokeAccess()
    await stopped
    return credentials
  }

  async function shutdown() {
    running = false
    endpoints = null
    sessions.clear()
    // Closing the IPC server drops all connections and state. Only an explicit
    // revocation rotates the credentials that the host needs on restart.
    await Promise.all([reset(), ipc?.close(), rest?.close(), widget?.close(), lan?.close()])
  }

  async function listen() {
    if (endpoints) return endpoints
    const addresses = {}
    try {
      if (rest) addresses.rest = (await rest.start()).url
      if (widget) addresses.obs = (await widget.start()).url
      if (lan) addresses.lan = await lan.start()
      if (ipc) {
        await ipc.start()
        addresses.ipc = ipc.socketPath
      }
      running = true
      collector?.start()
      endpoints = Object.freeze(addresses)
      return endpoints
    } catch (error) {
      await shutdown()
      throw error
    }
  }

  // Serialize start/stop, including a stop while a listener is still binding.
  let lifecycle = Promise.resolve()
  function enqueue(action) {
    const result = lifecycle.then(action)
    lifecycle = result.catch(() => {})
    return result
  }
  return {
    ipc, rest, obs, lan, collector, createMcpBridge, publishSnapshot, revokeAllAccess,
    getSnapshot:() => structuredClone(snapshot),
    getAlertState:() => structuredClone(alerts),
    start:() => enqueue(listen), stop:() => enqueue(shutdown),
  }
}

const help = [
  'Usage: node daemon/index.js [--ipc] [--rest] [--obs] [--lan] [--help]',
  'All listeners are disabled by default. HTTP listeners use ephemeral loopback ports.',
  'IPC requires T3_UM_PUBLISH_TOKEN and T3_UM_READ_TOKEN. T3_UM_IPC_PATH is optional.',
  'LAN requires T3_UM_TRUSTED_TUNNEL=1 for a trusted HTTPS tunnel on loopback.',
].join('\n')

async function main(args, env) {
  if (args.some(arg => !['--ipc', '--rest', '--obs', '--lan', '--help'].includes(arg))) {
    process.exitCode = 2
    return console.error(help)
  }
  if (args.includes('--help')) return console.log(help)
  const daemon = createCompanionDaemon({
    enableIpc:args.includes('--ipc'), enableRest:args.includes('--rest'),
    enableObs:args.includes('--obs'), enableLan:args.includes('--lan'),
    ipc:{socketPath:env.T3_UM_IPC_PATH, publishToken:env.T3_UM_PUBLISH_TOKEN, readToken:env.T3_UM_READ_TOKEN},
    lan:{trustedTunnel:env.T3_UM_TRUSTED_TUNNEL === '1'},
  })
  const stop = () => daemon.stop().catch(() => { process.exitCode = 1 })
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const endpoints = await daemon.start()
  for (const [name, url] of Object.entries(endpoints))
    console.log(name === 'ipc' ? 'IPC ready' : name.toUpperCase() + ' ' + url)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).catch(() => {
    console.error('Unable to start the companion. Check listener settings and --help.')
    process.exitCode = 1
  })
}
