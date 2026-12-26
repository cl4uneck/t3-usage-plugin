import {execFile} from 'node:child_process'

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
} finally {
  $icon.Dispose()
}
`

const appleScript = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv)
end run`

const failed = reason => ({delivered: false, reason})

function systemSender({title, body}) {
  const options = {windowsHide: true, timeout: 10_000, maxBuffer: 16_384}
  let executable, args
  switch (process.platform) {
    case 'win32': {
      executable = 'powershell.exe'
      args = ['-NoProfile', '-NonInteractive', '-Command', balloon]
      const env = {}
      for (const [key, value] of Object.entries(process.env)) {
        if (!/^T3_UM_/i.test(key)) env[key] = value
      }
      env.T3_NOTICE_TITLE = title
      env.T3_NOTICE_BODY = body
      options.env = env
      break
    }
    case 'darwin':
      executable = '/usr/bin/osascript'
      args = ['-e', appleScript, '--', title, body]
      break
    case 'linux':
      executable = 'notify-send'
      args = ['--', title, body]
      break
    default:
      return failed('unsupported')
  }
  return new Promise((resolve, reject) => {
    execFile(executable, args, options, (error, stdout, stderr) => {
      if (!error) return resolve({delivered: true})
      if (/not authorized|access denied|permission denied|not allowed/i.test(stderr)) {
        return resolve(failed('denied'))
      }
      reject(error)
    })
  })
}

// Persist permissionState with the caller's preferences between daemon runs.
// Only user-facing copy goes to the OS. Account keys stay in the local queue.
export function createNotifier({enabled = false, permissionState = 'unknown', sender = systemSender} = {}) {
  const pending = new Set()
  let queue = Promise.resolve()

  function blocked() {
    if (enabled !== true) return 'disabled'
    if (permissionState === 'denied' || permissionState === 'unsupported') return permissionState
  }

  async function deliver(message) {
    let result
    try {
      result = await sender({title: message.title, body: message.body})
    } catch (error) {
      if (['EACCES', 'EPERM', 'denied', 'permission_denied'].includes(error?.code) ||
          error?.name === 'NotAllowedError') {
        result = failed('denied')
      } else {
        result = failed(error?.code === 'ENOENT' ? 'unsupported' : 'delivery_failed')
      }
    }
    const reasons = [result?.permissionState, result?.reason]
    if (reasons.includes('denied') || reasons.includes('permission_denied')) {
      permissionState = 'denied'
      return failed(permissionState)
    }
    if (reasons.includes('unsupported')) {
      permissionState = 'unsupported'
      return failed(permissionState)
    }
    if (result === false || result?.delivered === false) return failed(result?.reason ?? 'delivery_failed')
    permissionState = 'granted'
    return {delivered: true}
  }

  // Serialize attempts so queued alerts see any denial from the first attempt.
  function schedule({accountKey, title, body}, delayMs = 0) {
    const reason = blocked()
    if (reason) return Promise.resolve(failed(reason))
    if (!Number.isFinite(delayMs) || delayMs > 2_147_483_647) return Promise.resolve(failed('invalid_delay'))
    return new Promise(resolve => {
      const item = {accountKey, resolve}
      pending.add(item)
      function enqueue() {
        queue = queue.then(async () => {
          if (!pending.delete(item)) return
          const reason = blocked()
          resolve(reason ? failed(reason) : await deliver({title, body}))
        })
      }
      if (delayMs > 0) item.timer = setTimeout(enqueue, delayMs)
      else enqueue()
    })
  }

  function cancelScheduled(accountKey) {
    for (const item of pending) {
      if (accountKey !== undefined && item.accountKey !== accountKey) continue
      clearTimeout(item.timer)
      pending.delete(item)
      item.resolve(failed('cancelled'))
    }
  }

  return {
    get permissionState() { return permissionState },
    send: message => schedule(message),
    schedule,
    cancelScheduled,
    setEnabled(value) {
      enabled = value === true
      if (!enabled) cancelScheduled()
    },
  }
}
