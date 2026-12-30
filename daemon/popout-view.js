// Exchange a display grant once. Subsequent reads use a same-origin HttpOnly cookie.
function display() {
  const find = id => document.getElementById(id)
  const form = find('connect')
  const status = find('state')
  const rows = find('rows')
  const stop = find('stop')
  let session

  function disconnect(message) {
    session?.abort()
    session = null
    status.textContent = message
    rows.replaceChildren()
    stop.hidden = true
    form.hidden = false
  }

  function draw({meta, data}) {
    const online = meta.source === 'online'
    const stale = meta.freshness === 'stale' || data.quotas.some(row => row.quality !== 'fresh')
    status.textContent = (!online ? 'Source disconnected · Last known values' : stale ? 'Stale measurements' : 'Connected') +
      ' · ' + meta.coverage + ' · ' + new Date(meta.generatedAt).toLocaleTimeString()
    rows.replaceChildren()
    if (!data.quotas.length) rows.textContent = 'No quota measurements available.'
    for (const quota of data.quotas) {
      const item = document.createElement('article')
      const name = document.createElement('strong')
      name.textContent = [quota.provider, quota.account, quota.group, quota.window].join(' · ')
      const value = document.createElement('b')
      value.textContent = quota.remainingPercent === null ? 'Unknown' :
        Number(quota.remainingPercent.toFixed(1)) + '% left'
      const detail = document.createElement('small')
      detail.textContent = (online ? quota.quality : 'stale') +
        (quota.resetsAt ? ' · Expected reset ' + new Date(quota.resetsAt).toLocaleString() : '')
      item.append(name, value, detail)
      rows.append(item)
    }
    return meta
  }

  async function connect(signal, environment) {
    const headers = {'X-Monitor-Display':'1'}
    let delay = 1000
    while (!signal.aborted) {
      const attempt = new AbortController()
      const cancel = () => attempt.abort()
      signal.addEventListener('abort', cancel, {once:true})
      let timer, etag, current
      function timeout(ms) {
        clearTimeout(timer)
        timer = setTimeout(cancel, ms)
      }
      async function read(path) {
        timeout(10_000)
        const conditional = path === '/snapshot' && etag
        const response = await fetch(document.body.dataset.base + path + '?environment=' +
          encodeURIComponent(environment), {headers:conditional ? {...headers, 'If-None-Match':etag} : headers,
          signal:attempt.signal, credentials:'same-origin',
          mode:'same-origin', redirect:'error', cache:'no-store'})
        signal.throwIfAborted()
        if (conditional && response.status === 304) return response
        if (response.status === 401) disconnect('Access revoked or invalid token.')
        if (response.status === 403) disconnect('Access denied. Use a display token for this environment.')
        if (response.status === 429) delay = Math.max(delay, Number(response.headers.get('Retry-After')) * 1000)
        if (!response.ok) throw new Error()
        return response
      }
      async function refresh() {
        const response = await read('/snapshot')
        if (response.status === 304) return
        const body = await response.json()
        signal.throwIfAborted()
        etag = response.headers.get('ETag')
        current = draw(body)
      }
      try {
        await refresh()
        // Read frames serially so a late response cannot overwrite a newer one.
        const reader = (await read('/events')).body.pipeThrough(new TextDecoderStream()).getReader()
        let buffer = ''
        while (!signal.aborted) {
          timeout(45_000)
          const {done, value} = await reader.read()
          if (done) break
          buffer += value
          const frames = buffer.split('\n\n')
          buffer = frames.pop()
          let changed = false
          for (const frame of frames) {
            // Recheck time-dependent freshness if the publisher falls silent.
            if (frame === ': keepalive') {
              delay = 1000
              changed = true
            }
            const line = frame.split('\n').find(line => line.startsWith('data:'))
            if (!line) continue
            const event = JSON.parse(line.slice(5))
            if (event.kind !== 'changed' || event.epoch !== current.epoch || event.sequence > current.sequence)
              changed = true
          }
          if (changed) await refresh()
        }
      } catch {
        // A closed stream and a failed read share the same reconnect path.
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        cancel()
      }
      if (signal.aborted) return
      rows.replaceChildren()
      status.textContent = 'Disconnected · Retrying in ' + Math.ceil(delay / 1000) + 's'
      await new Promise(resolve => {
        const finish = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', finish)
          resolve()
        }
        timer = setTimeout(finish, delay)
        signal.addEventListener('abort', finish, {once:true})
      })
      delay = Math.min(delay * 2, 30_000)
    }
  }

  form.onsubmit = async event => {
    event.preventDefault()
    const token = find('token').value.trim()
    find('token').value = ''
    form.hidden = true
    stop.hidden = false
    status.textContent = 'Connecting…'
    session = new AbortController()
    const {signal} = session
    try {
      const response = await fetch('/popout/session', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({token}), credentials:'same-origin', mode:'same-origin', redirect:'error',
        cache:'no-store', signal})
      if (signal.aborted) return
      if (!response.ok) return disconnect('Access revoked or invalid display token.')
      connect(signal, find('environment').value)
    } catch {
      if (!signal.aborted) disconnect('Unable to connect. Check the local service.')
    }
  }
  stop.onclick = () => disconnect('Disconnected')
  window.addEventListener('pagehide', stop.onclick)
}

export const popoutScript = '(' + display.toString().replaceAll('\r\n', '\n') + ')()'

export function renderServicePopoutHtml({title = 'T3 Usage Monitor', apiBase = '/api/v1'} = {}) {
  if (!['', '/api/v1'].includes(apiBase)) throw new Error('Expected a local REST path')
  const label = title.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${label}</title>
<style>
  :root{color-scheme:light dark;font:15px/1.45 system-ui,sans-serif;--line:#d9dde6;--accent:#176558}
  @media(prefers-color-scheme:dark){:root{--line:#39414c;--accent:#79d9bf}}
  body{max-width:52rem;margin:auto;padding:clamp(1rem,4vw,2.5rem);overflow-wrap:anywhere}
  h1{margin:0;font-size:1.25rem}p,small{opacity:.78}button,input{padding:.6rem;font:inherit;
    border:1px solid var(--line);border-radius:.5rem}button{cursor:pointer}#stop{float:right}
  label{display:grid;gap:.25rem;margin-bottom:.75rem}input{min-width:0}form{max-width:26rem}
  section{display:grid;gap:.8rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,19rem),1fr))}
  article{display:grid;gap:.5rem;border:1px solid var(--line);border-radius:.8rem;padding:1rem}
  b{font-size:1.65rem;color:var(--accent);font-variant-numeric:tabular-nums}
</style></head>
<body data-base="${apiBase}">
<button id="stop" hidden>Disconnect</button><h1>${label}</h1>
<p id="state" role="status">Disconnected</p>
<form id="connect" autocomplete="off">
  <label>Environment<input id="environment" value="local" pattern="[A-Za-z0-9_\\-]{1,64}" required></label>
  <label>Display token<input id="token" type="password" autocomplete="off" required></label>
  <button>Connect</button>
</form>
<section id="rows" aria-label="Quota windows"></section>
<script>${popoutScript}</script></body></html>`
}
