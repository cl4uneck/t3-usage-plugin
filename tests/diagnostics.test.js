import test from 'node:test'
import assert from 'node:assert/strict'
import {createDiagnostics, recordDiagnostic, redactValue, previewDiagnosticsExport, clearDiagnostics} from '../src/diagnostics.js'

test('bounded diagnostics evict oldest and clear without mutation', () => {
  let diag = createDiagnostics({maxEntries: 2, appVersion: '1.0.0'})
  for (const code of ['one', 'two', 'three']) diag = recordDiagnostic(diag, {code, now: 10})
  assert.deepEqual(diag.entries.map(entry => entry.code), ['two', 'three'])
  assert.equal(clearDiagnostics(diag).entries.length, 0)
  assert.equal(diag.entries.length, 2)
  assert.equal(recordDiagnostic(createDiagnostics({maxEntries: 0}), {code: 'one'}).entries.length, 0)
})
test('redaction removes sensitive keys, credentials and paths recursively', () => {
  const value = redactValue({chat: 'private conversation', nested: ['person@example.com', 'Bearer abc123', 'sk-abcdef', 'ghp_abcdef', 'C:\\Users\\person\\file', 'D:\\work\\file', '/Users/person/file', '/home/person/file', '?token=abc'], authorization: 'abc'})
  const output = JSON.stringify(value)
  for (const secret of ['private conversation', 'person@example.com', 'abc123', 'sk-abcdef', 'ghp_abcdef', 'person/file', 'work', 'token=abc']) assert.equal(output.includes(secret), false)
})
test('preview is explicit and contains only safe metadata', () => {
  let diag = createDiagnostics({appVersion: '1.2.3', t3Version: '2.0.0'})
  diag = recordDiagnostic(diag, {code: 'refresh', meta: {count: 2, message: 'private', note: 'person@example.com', token: 'sk-abc'}, now: 3})
  const preview = previewDiagnosticsExport(diag, {now: 4})
  assert.equal(preview.count, 1)
  assert.deepEqual(JSON.parse(preview.json).entries[0].meta, {count: 2})
  assert.doesNotMatch(preview.json, /private|person@example\.com|sk-abc/)
})
test('preview redacts mutated or directly supplied entries', () => {
  const dirty = {
    appVersion: '1.2.3',
    t3Version: '2.0.0',
    entries: [{code: 'person@example.com', email: 'secret@example.com', token: 'sk-live123', meta: {count: 1, path: 'C:\\Users\\alice\\file', note: 'Bearer xyz999'}}]
  }
  const preview = previewDiagnosticsExport(dirty, {now: 4})
  assert.equal(preview.count, 1)
  assert.doesNotMatch(preview.json, /person@example\.com|secret@example\.com|sk-live123|alice|xyz999/)
  assert.deepEqual(preview.entries[0].meta, {count: 1, note: '[redacted]'})
})
