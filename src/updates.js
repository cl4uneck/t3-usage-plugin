export const RELEASES_URL = 'https://api.github.com/repos/cl4uneck/t3-usage-plugin/releases?per_page=10'
export const UPDATE_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000

const re = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.([1-9]\d*))?$/
const stage = { alpha: 0, beta: 1, rc: 2 }

function parse(v) {
  const m = re.exec(String(v ?? '').trim())
  if (!m) return null
  return { n: [+m[1], +m[2], +m[3]], pre: m[4] ? [stage[m[4]], +m[5]] : null }
}

export function compareVersions(a, b) {
  const x = parse(a), y = parse(b)
  if (!x || !y) return null
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] < y.n[i] ? -1 : 1
  if (!x.pre && !y.pre) return 0
  if (!x.pre) return 1
  if (!y.pre) return -1
  for (let i = 0; i < 2; i++) if (x.pre[i] !== y.pre[i]) return x.pre[i] < y.pre[i] ? -1 : 1
  return 0
}

export function selectLatestRelease(releases, currentVersion, includePrerelease, checkedAt = Date.now()) {
  const cur = String(currentVersion ?? '').replace(/^v/, '')
  const pre = includePrerelease ?? cur.startsWith('0.')
  let best = null
  for (const r of Array.isArray(releases) ? releases : []) {
    if (!r || typeof r !== 'object' || r.draft === true) continue
    const tag = r.tag_name
    const version = String(tag ?? '').replace(/^v/, '')
    const parsed = parse(version)
    if (parsed === null) continue
    const isPre = r.prerelease === true || parsed.pre !== null || version.startsWith('0.')
    if (isPre && !pre) continue
    if (compareVersions(version, cur) !== 1) continue
    if (!best || compareVersions(version, best.version) === 1) {
      best = { version, tag, prerelease: isPre, checkedAt }
    }
  }
  return best
}

export function shouldCheckUpdates(cache, now, intervalMs = UPDATE_CHECK_INTERVAL_MS) {
  return !cache || !Number.isFinite(cache.checkedAt) || cache.checkedAt > now + 5 * 60000 || (now - cache.checkedAt) >= intervalMs
}

export function isUpdateDismissed(update, dismissedVersion) {
  return !update || update.version === dismissedVersion
}

export async function checkForUpdates({ currentVersion, includePrerelease, now = Date.now(), fetchImpl = globalThis.fetch } = {}) {
  const fail = { status: 'error', checkedAt: now, latest: null }
  if (typeof fetchImpl !== 'function') return fail
  try {
    const res = await fetchImpl(RELEASES_URL, {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json' },
      credentials: 'omit',
      cache: 'no-store'
    })
    if (!res || !res.ok) return fail
    const list = await res.json()
    if (!Array.isArray(list)) return fail
    return { status: 'ok', checkedAt: now, latest: selectLatestRelease(list, currentVersion, includePrerelease, now) }
  } catch {
    return fail
  }
}
