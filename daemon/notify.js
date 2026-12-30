import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'

const winrt = String.raw`
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime] > $null
[Windows.UI.Notifications.ToastNotification,Windows.UI.Notifications,ContentType=WindowsRuntime] > $null
[Windows.UI.Notifications.ScheduledToastNotification,Windows.UI.Notifications,ContentType=WindowsRuntime] > $null
[Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom.XmlDocument,ContentType=WindowsRuntime] > $null
$app = Get-StartApps | Where-Object { $_.AppID -like '*\WindowsPowerShell\v1.0\powershell.exe' } | Select-Object -First 1
if (!$app) { throw 'Toast identity unavailable' }
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app.AppID)
$action = $env:T3_NOTICE_ACTION
if ($action -ne 'show') {
  foreach ($item in $notifier.GetScheduledToastNotifications()) {
    if (($action -eq 'cleanup' -and $item.Group -like 't3um*') -or
        ($item.Group -eq $env:T3_NOTICE_GROUP -and ($action -eq 'cancel' -or $item.Tag -eq $env:T3_NOTICE_TAG))) {
      $notifier.RemoveFromSchedule($item)
    }
  }
  if ($action -ne 'schedule') { return }
}
if ($notifier.Setting.ToString() -ne 'Enabled') { throw 'Permission denied' }
$xml = [Windows.Data.Xml.Dom.XmlDocument]::new()
$xml.LoadXml($env:T3_NOTICE_XML)
if ($action -eq 'schedule') {
  $at = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:T3_NOTICE_AT)
  $toast = [Windows.UI.Notifications.ScheduledToastNotification]::new($xml, $at)
} else {
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
}
$toast.Tag = $env:T3_NOTICE_TAG
$toast.Group = $env:T3_NOTICE_GROUP
if ($action -eq 'schedule') { $notifier.AddToSchedule($toast) } else { $notifier.Show($toast) }
`

const balloon = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$icon = New-Object System.Windows.Forms.NotifyIcon
try {
  $icon.Icon = [System.Drawing.SystemIcons]::Information
  $icon.Visible = $true
  $icon.ShowBalloonTip(5000, $env:T3_NOTICE_TITLE, $env:T3_NOTICE_BODY, 'Info')
  Start-Sleep -Seconds 5
} finally { $icon.Dispose() }
`

const appleScript = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv)
end run`
const hash = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 12)
const xml = text => String(text ?? '').replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&apos;')
const failed = reason => ({delivered:false, reason, deliveryMode:'none'})
const delivered = deliveryMode => ({delivered:true, reason:null, deliveryMode})

function systemSender(platform, execute) {
  return async function send({title, body, accountKey, eventKey}, action = 'show', at) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^T3_(UM|NOTICE)_/i.test(key)))
    const options = {windowsHide:true, timeout:12_000, maxBuffer:16_384, env}
    function run(file, args, mode) {
      return new Promise(resolve => execute(file, args, options, (error, stdout, stderr) => {
        if (!error) return resolve(delivered(mode))
        const denied = /not authorized|access denied|permission denied|not allowed|0x80070005/i.test(stderr) ||
          ['EPERM', 'EACCES'].includes(error.code)
        resolve(failed(denied ? 'denied' : error.code === 'ENOENT' ? 'unsupported' : 'delivery_failed'))
      }))
    }
    if (platform === 'darwin') return run('/usr/bin/osascript', ['-e', appleScript, '--', title, body], 'in-process')
    if (platform === 'linux') return run('notify-send', ['--', title, body], 'in-process')
    if (platform !== 'win32') return failed('unsupported')
    Object.assign(env, {T3_NOTICE_ACTION:action, T3_NOTICE_GROUP:'t3um' + hash(accountKey),
      T3_NOTICE_TAG:hash(eventKey ?? [title, body, at]), T3_NOTICE_AT:String(at ?? ''),
      T3_NOTICE_XML:'<toast><visual><binding template="ToastGeneric"><text>' + xml(title) +
        '</text><text>' + xml(body) + '</text></binding></visual></toast>'})
    const powershell = (script, mode) => run('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script], mode)
    const result = await powershell(winrt, action === 'schedule' ? 'os-scheduled' : 'in-process')
    if (action !== 'show' || result.delivered || result.reason !== 'delivery_failed') return result
    Object.assign(env, {T3_NOTICE_TITLE:title, T3_NOTICE_BODY:body})
    return powershell(balloon, 'fallback-balloon')
  }
}

export function createNotifier({enabled = false, permissionState = 'unknown', sender,
  platform = process.platform, execFileImpl = execFile, now = Date.now, osSender} = {}) {
  const native = osSender ?? systemSender(platform, execFileImpl)
  const canSchedule = platform === 'win32' && (!sender || !!osSender)
  const pending = new Set()
  let queue = Promise.resolve()
  function enqueue(work) {
    const job = queue.then(work)
    queue = job.catch(() => {})
    return job
  }
  function blocked() {
    if (enabled !== true) return 'disabled'
    if (permissionState === 'denied' || permissionState === 'unsupported') return permissionState
  }
  async function attempt(message, action = 'show', at) {
    let result
    try {
      result = action === 'show' && sender ? await sender({title:message.title, body:message.body})
        : await native(message, action, at)
    } catch (error) {
      const denied = ['EACCES', 'EPERM', 'denied', 'permission_denied'].includes(error?.code) ||
        error?.name === 'NotAllowedError'
      result = failed(denied ? 'denied' : error?.code === 'ENOENT' ? 'unsupported' : 'delivery_failed')
    }
    if (action === 'cleanup' || action === 'cancel') return result ?? delivered('none')
    const reasons = [result?.permissionState, result?.reason]
    if (reasons.includes('denied') || reasons.includes('permission_denied')) return failed(permissionState = 'denied')
    if (reasons.includes('unsupported') && action === 'show') return failed(permissionState = 'unsupported')
    if (result === false || result?.delivered === false) return failed(result?.reason ?? 'delivery_failed')
    permissionState = 'granted'
    return delivered(result?.deliveryMode ?? (action === 'schedule' ? 'os-scheduled' : 'in-process'))
  }

  function schedule(message, delayMs = 0, {osOnly = false} = {}) {
    const reason = blocked()
    if (reason) return Promise.resolve(failed(reason))
    if (!Number.isFinite(delayMs) || (!canSchedule && delayMs > 2_147_483_647))
      return Promise.resolve(failed('invalid_delay'))
    const at = Math.round(now() + delayMs)
    return new Promise(resolve => {
      const item = {accountKey:message.accountKey, resolve}
      pending.add(item)
      function finish(result) {
        if (pending.delete(item)) resolve(result)
      }
      function show() {
        enqueue(async () => {
          if (!pending.has(item)) return
          const reason = blocked()
          finish(reason ? failed(reason) : await attempt(message))
        })
      }
      function timer() {
        if (!pending.has(item)) return
        const remaining = at - now()
        if (remaining > 0) item.timer = setTimeout(timer, Math.min(remaining, 2_147_483_647))
        else show()
      }
      if (delayMs > 0 && canSchedule) {
        enqueue(async () => {
          if (!pending.has(item)) return
          if (blocked()) return finish(failed(blocked()))
          const result = await attempt(message, 'schedule', at)
          if (result.delivered || osOnly || blocked()) finish(result)
          else timer()
        })
      } else if (osOnly) finish(failed('unsupported'))
      else if (delayMs > 0) timer()
      else show()
    })
  }

  function cancelOsScheduled(accountKey) {
    return canSchedule ? enqueue(() => attempt({accountKey}, accountKey === undefined ? 'cleanup' : 'cancel'))
      : Promise.resolve(failed('unsupported'))
  }
  function cancelScheduled(accountKey, {preserveOs = false} = {}) {
    for (const item of pending) {
      if (accountKey !== undefined && item.accountKey !== accountKey) continue
      clearTimeout(item.timer)
      pending.delete(item)
      item.resolve(failed('cancelled'))
    }
    if (!preserveOs) return cancelOsScheduled(accountKey)
  }
  return {
    get permissionState() { return permissionState },
    canSchedule, send:message => schedule(message), schedule, cancelScheduled, cancelOsScheduled,
    cleanupAll:() => cancelScheduled(),
    async testNotification() {
      const result = await schedule({title:'T3 Usage Monitor', body:'Test notification'})
      return {...result, permissionState}
    },
    setEnabled(value) {
      enabled = value === true
      if (!enabled) return cancelScheduled()
    },
  }
}
