import fs from 'node:fs';
import path from 'node:path';
import { inflateRawSync, crc32 } from 'node:zlib';
const MAX_TOTAL = 100 * 1024 * 1024;
import { fileURLToPath } from 'node:url';

const markers = ['6c657631706573', '74332d75736167652d6d6f6e69746f722d646576'].map(x => Buffer.from(x, 'hex').toString());
const files = ['dist/usage-monitor.mjs', 'dist/usage-monitor.css', 'artifacts/demo.html', 'artifacts/t3-usage-monitor-module.zip'];
export function scanContent(content, name = '', { forbidDemo = false } = {}) {
  const text = Buffer.isBuffer(content) ? content.toString('utf8') : String(content);
  const findings = [];
  const add = kind => findings.push({ path: name, kind });
  if (markers.some(m => text.toLowerCase().includes(m.toLowerCase()))) add('private marker');
  if (/(?:[a-z]:[\\/]{1,2}(?:(?:users|documents and settings|t3-usage-plugin|t3-usage-monitor|home|work|projects)[\\/]{1,2}|(?:users|t3-usage-plugin)\b)|\/(?:Users|home)\/[^\s/"'<>]+)/i.test(text)) add('local filesystem path');
  const emails = text.match(/[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,24}/gi) || [];
  if (emails.some(e => !/(?:@users\.noreply\.github\.com|@(?:example\.(?:com|org|net)))$/i.test(e))) add('email address');
  if (forbidDemo && /(?:\bdemo-[\w-]+|\bdemo\.js\b)/i.test(text)) add('demo fixture');
  return findings;
}
function zipEntries(buffer) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) if (buffer.readUInt32LE(i) === 0x06054b50 && i + 22 + buffer.readUInt16LE(i + 20) === buffer.length) { eocd = i; break; }
  if (eocd < 0) throw new Error('ZIP end record missing');
  const count = buffer.readUInt16LE(eocd + 10), centralSize = buffer.readUInt32LE(eocd + 12), start = buffer.readUInt32LE(eocd + 16);
  if (buffer.readUInt16LE(eocd + 4) || buffer.readUInt16LE(eocd + 6) || start + centralSize !== eocd || count === 0xffff) throw new Error('Unsupported ZIP format');
  const entries = []; let at = start, total = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > eocd || buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('Invalid ZIP directory');
    const flags = buffer.readUInt16LE(at + 8), method = buffer.readUInt16LE(at + 10), size = buffer.readUInt32LE(at + 20), expanded = buffer.readUInt32LE(at + 24), nl = buffer.readUInt16LE(at + 28), el = buffer.readUInt16LE(at + 30), cl = buffer.readUInt16LE(at + 32), offset = buffer.readUInt32LE(at + 42);
    const end = at + 46 + nl + el + cl;
    if (end > eocd || flags & 1 || offset + 30 > start || buffer.readUInt32LE(offset) !== 0x04034b50 || expanded > 100 * 1024 * 1024) throw new Error('Unsupported or invalid ZIP entry');
    const nameBytes = buffer.subarray(at + 46, at + 46 + nl);
    const name = nameBytes.toString('utf8');
    const localNameLength = buffer.readUInt16LE(offset + 26);
    if (offset + 30 + localNameLength > start || !buffer.subarray(offset + 30, offset + 30 + localNameLength).equals(nameBytes)) throw new Error('ZIP filename mismatch');
    total += expanded;
    if (total > MAX_TOTAL) throw new Error('ZIP aggregate size limit exceeded');
    const expectedCrc32 = buffer.readUInt32LE(at + 16);
    const dataAt = offset + 30 + buffer.readUInt16LE(offset + 26) + buffer.readUInt16LE(offset + 28);
    if (dataAt + size > start) throw new Error('Invalid ZIP entry size');
    const data = buffer.subarray(dataAt, dataAt + size);
    const content = method === 0 ? data : method === 8 ? inflateRawSync(data, { maxOutputLength: 100 * 1024 * 1024 }) : (() => { throw new Error('Unsupported ZIP compression'); })();
    if (content.length !== expanded) throw new Error('ZIP entry size mismatch');
    if ((crc32(content) >>> 0) !== expectedCrc32) throw new Error('ZIP CRC mismatch');
    entries.push({name, content}); at = end;
  }
  if (at !== eocd) throw new Error('Invalid ZIP directory size');
  return entries;
}
export function scanArtifacts(root = process.cwd()) {
  const findings = [];
  const companion = 'artifacts/t3-usage-monitor-companion.zip';
  const targets = fs.existsSync(path.join(root, companion)) ? [...files, companion] : files;
  for (const name of targets) {
    try {
      const data = fs.readFileSync(path.join(root, name));
      if (name.endsWith('.zip')) {
        for (const entry of zipEntries(data)) {
          findings.push(...scanContent(entry.name, `${name}:entry name`, {forbidDemo: true}));
          if (/\.(?:m?js|cjs|css|html?|json|md|txt|xml|svg|ya?ml)$/i.test(entry.name) || (!/\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|eot)$/i.test(entry.name) && !entry.content.includes(0))) findings.push(...scanContent(entry.content, `${name}:${entry.name}`, {forbidDemo: true}));
        }
      } else findings.push(...scanContent(data, name, {forbidDemo: name === 'dist/usage-monitor.mjs'}));
    } catch (error) { findings.push({path: name, kind: `cannot scan: ${error.message}`}); }
  }
  return findings;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = scanArtifacts();
  if (process.argv.includes('--json')) console.log(JSON.stringify({ok: !findings.length, findings}, null, 2));
  else console.log(findings.length ? findings.map(f => `${f.path}: ${f.kind}`).join('\n') : 'Artifact privacy checks passed.');
  if (findings.length) process.exitCode = 1;
}

