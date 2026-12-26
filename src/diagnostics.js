export const DIAG_SCHEMA = 1
const forbidden = /email|token|secret|password|cookie|authorization|prompt|message|chat|content|path|home/i
const scrub = value => value
  .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[redacted]')
  .replace(/\b(?:sk-[\w-]+|gh[pousr]_[\w]+|Bearer\s+[^\s,;]+|Authorization\s*[:=]\s*[^\s,;]+)/gi, '[redacted]')
  .replace(/([?&][^=\s&]*(?:token|secret|password|key|auth)[^=\s&]*=)[^&#\s]*/gi, '$1[redacted]')
  .replace(/\b[A-Za-z]:\\(?:[^\s"'<>|]+\\?)+/g, '[redacted]')
  .replace(/\/(?:Users|home)\/[^\s"'<>]+/g, '[redacted]')
export function redactValue(value) {
  const seen = new WeakSet()
  function visit(item) {
    if (typeof item === 'string') return scrub(item)
    if (item === null || typeof item === 'boolean') return item
    if (typeof item === 'number') return Number.isFinite(item) ? item : null
    if (typeof item !== 'object' || seen.has(item)) return null
    seen.add(item)
    if (Array.isArray(item)) return item.map(visit)
    return Object.fromEntries(Object.entries(item).filter(([key]) => !forbidden.test(key)).map(([key, val]) => [scrub(key), visit(val)]))
  }
  return visit(value)
}
const safeCode = (value, fallback) => typeof value === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(value) && !forbidden.test(value) && scrub(value) === value ? value : fallback
const safeVersion = value => typeof value === 'string' && /^v?\d+(?:\.\d+){0,3}(?:[-+][a-z0-9.-]+)?$/i.test(value) ? value : null
const timestamp = value => Number.isFinite(value) ? value : null
export function createDiagnostics({maxEntries = 200, appVersion = null, t3Version = null} = {}) {
  return {maxEntries: Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : 200, appVersion: safeVersion(appVersion), t3Version: safeVersion(t3Version), entries: []}
}
export function recordDiagnostic(diag, {code, level = 'info', component = 'monitor', meta = null, now = Date.now()}) {
  // Metadata is restricted to numeric counters and booleans; arbitrary text is never retained.
  const counters = meta && typeof meta === 'object' && !Array.isArray(meta)
    ? Object.fromEntries(Object.entries(meta).filter(([key, value]) => /^[a-z][a-z0-9_]{0,63}$/i.test(key) && !forbidden.test(key) && ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean')))
    : null
  const entry = {code: safeCode(code, 'unknown'), level: ['info', 'warn', 'error'].includes(level) ? level : 'info', component: safeCode(component, 'monitor'), timestamp: timestamp(now), meta: counters}
  return {...diag, entries: diag.maxEntries ? [...diag.entries, entry].slice(-diag.maxEntries) : []}
}
export function previewDiagnosticsExport(diag, {now = Date.now()} = {}) {
  const entries = redactValue(Array.isArray(diag?.entries) ? diag.entries : [])
  const data = {schema: DIAG_SCHEMA, exportedAt: timestamp(now), appVersion: safeVersion(diag?.appVersion), t3Version: safeVersion(diag?.t3Version), count: entries.length, entries}
  return {...data, json: JSON.stringify(data, null, 2)}
}
export function clearDiagnostics(diag) { return {...diag, entries: []} }
