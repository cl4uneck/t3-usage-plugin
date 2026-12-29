import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { scanArtifacts, scanContent } from '../scripts/verify-privacy.mjs';
import { artifactInfo, createReport, checkFromOutcome } from '../scripts/ci-report.mjs';

const sha = 'a'.repeat(40);
const body = `## Task ID\nCI-01\n## Outcome\nChecks added.\n## Verification evidence\nnode --test tests/example.test.js; exit code: 0\n## Privacy/leak check\nConfirmed clean.\n## Independent AI/Maintainer review\nReviewer: independent-model\nReview reference: https://example.com/review\nReviewed HEAD SHA: ${sha}\n## Test justification\nThe previous assertion checked obsolete behavior and the replacement covers the new contract.`;
const python = process.platform === 'win32' ? 'python' : 'python3';
function gate(bodyText = body, options = {}) {
  const script = `import json,sys\nfrom scripts.pr_review_gate import evaluate_pr\nx=json.load(sys.stdin)\nprint(json.dumps(evaluate_pr(**x)))`;
  const input = {body:bodyText, head_sha:sha, pr_author:'author', changed_files:{'src/ok.js':'safe'}, removed_tests:false, ...options};
  const result = spawnSync(python, ['-c', script], {input:JSON.stringify(input), encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
}
function zip(content = Buffer.from('safe'), corrupt = false) {
  const name = Buffer.from('safe.txt'), crc = crc32(content) >>> 0;
  const local = Buffer.alloc(30); local.writeUInt32LE  (0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14); local.writeUInt32LE(content.length, 18); local.writeUInt32LE(content.length, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(corrupt ? (crc ^ 1) >>> 0 : crc, 16); central.writeUInt32LE(content.length, 20); central.writeUInt32LE(content.length, 24); central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(local.length + name.length + content.length, 16);
  return Buffer.concat([local,name,content,central,name,end]);
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'governance-')); t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  for (const name of ['dist/usage-monitor.mjs','dist/usage-monitor.css','artifacts/demo.html','artifacts/t3-usage-monitor-module.zip']) { const target=path.join(root,name); fs.mkdirSync(path.dirname(target),{recursive:true}); fs.writeFileSync(target,name.endsWith('.zip') ? zip() : 'safe'); }
  return root;
}
test('privacy scan covers artifacts and detects leaks', t => {
  const root = fixture(t);
  assert.deepEqual(scanArtifacts(root), []);
  fs.writeFileSync(path.join(root, 'artifacts/t3-usage-monitor-module.zip'), zip(Buffer.from('safe'), true));
  assert.ok(scanArtifacts(root).some(f => /CRC/.test(f.kind)));
  fs.writeFileSync(path.join(root, 'artifacts/t3-usage-monitor-module.zip'), zip(Buffer.from(['real','private.com'].join('@'))));
  assert.ok(scanArtifacts(root).some(f => f.kind === 'email address'));
  for (const content of [['person', 'private.com'].join('@'), ['C:', 'Users', 'person', 'file'].join('\\'), ['C:', 'Users', 'person', 'file'].join('\\\\'), ['', 'home', 'person', 'file'].join('/'), ...['6c657631706573', '74332d75736167652d6d6f6e69746f722d646576'].map(x => Buffer.from(x, 'hex').toString())]) assert.ok(scanContent(content, 'x').length);
  assert.ok(scanContent('demo-account-1', 'x', {forbidDemo:true}).length);
  assert.equal(scanContent('someone@example.com', 'x').length, 0);
});
test('report binds SHA, digests and failure reasons', t => {
  const root = fixture(t);
  const commit = spawnSync('git', ['rev-parse','HEAD'], {encoding:'utf8'}).stdout.trim();
  const artifacts = artifactInfo(root);
  assert.equal(artifacts.length, 4);
  for (const item of artifacts) { const bytes = readFileSync(path.join(root, item.path)); assert.equal(item.sha256, createHash('sha256').update(bytes).digest('hex')); assert.equal(item.sizeBytes, bytes.length); }
  const pass = checkFromOutcome('build','npm run build','success');
  const fail = checkFromOutcome('tests','npm test','failure');
  const report = createReport({commitSha:commit, branch:'main', checks:[pass, fail], artifacts});
  assert.equal(report.schemaVersion, 1); assert.equal(report.commitSha, commit); assert.equal(report.overallStatus, 'fail');
  assert.match(report.checks[1].failureReason, /failure/); assert.equal(createReport({commitSha:commit, branch:'main', checks:[pass]}).overallStatus, 'pass');
});
test('review gate validates evidence and current independent review', () => {
  assert.equal(gate().ok, true);
  assert.equal(gate(body.replace('Reviewer: independent-model', 'Reviewer:')).ok, false);
  assert.equal(gate(body.replace('Reviewer: independent-model', '<!-- Reviewer: independent-model -->')).ok, false);
  assert.equal(gate(body.replace('Confirmed clean.', 'Not clean.')).ok, false);
  assert.equal(gate(body.replace('exit code: 0', 'exit code: 0; exit code: 1')).ok, false);
  assert.deepEqual(gate(body, {changed_paths:['.github/workflows/check.yml','scripts/old.js','other/new.js']}).sensitivePathsTouched, ['.github/workflows/check.yml','scripts/old.js']);
  const template = readFileSync('.github/PULL_REQUEST_TEMPLATE.md', 'utf8')
    .replace('## Task ID\n', '## Task ID\nCI-01\n').replace('## Outcome\n', '## Outcome\nChecks added.\n')
    .replace('Command + exit code: 0', 'node --test tests/example.test.js; exit code: 0')
    .replace('Explicitly confirm that the privacy/leak check passed and is clean.', 'Confirmed clean.')
    .replace('- Reviewer identity/model:', '- Reviewer identity/model: independent-model')
    .replace('- Review reference (HTTPS URL):', '- Review reference (HTTPS URL): https://example.com/review')
    .replace('- Reviewed full HEAD SHA (40 hex chars):', '- Reviewed full HEAD SHA (40 hex chars): ' + sha);
  assert.equal(gate(template).ok, true);
  assert.equal(gate(template.replace('Confirmed clean.', 'Explicitly confirm that the privacy/leak check passed and is clean.')).ok, false);
  for (const text of ['Confirmed leaks.', 'Confirmed 1 leak.', 'Leaks confirmed.', '10 leaks found.', 'Leaks found.', 'Not clean.', 'Failed', 'Pending', 'TODO', 'Placeholder']) assert.equal(gate(body.replace('Confirmed clean.', text)).ok, false, text);
  for (const text of ['No leaks found.', '0 leaks found.', 'Confirmed clean.', 'Confirmed leak-free.', 'Privacy check passed.', 'Privacy/leak check passed.', 'No sensitive or personal data.']) assert.equal(gate(body.replace('Confirmed clean.', text)).ok, true, text);
  assert.equal(gate(template.replace(/\r?\n/g, '\r\n')).ok, true);
  for (const badCode of ['-1', '-0', '-01']) assert.equal(gate(body.replace('node --test tests/example.test.js; exit code: 0', `node --test tests/example.test.js; exit code: 0\npython bad.py; exit code: ${badCode}`)).ok, false, badCode);
  assert.equal(gate(body.replace('exit code: 0', 'exit=-2')).ok, false);
  assert.equal(gate(body.replace('exit code: 0', 'exit code: -0')).ok, false);
  const workflow = readFileSync('.github/workflows/pr-review-gate.yml', 'utf8');
  assert.match(workflow, /pull_request_target:/);
  assert.ok(workflow.includes('ref: ${{ github.event.pull_request.base.sha }}'));
  assert.match(workflow, /contents: read/);

  assert.equal(gate(body.replace(sha, 'b'.repeat(40))).ok, false);
  assert.equal(gate(body.replace(sha, '')).ok, false);
  assert.equal(gate(body.replace('independent-model', 'author')).ok, false);
  assert.equal(gate(body.replace('independent-model', 'self')).ok, false);
  assert.equal(gate(body.replace('Confirmed clean.', 'TODO')).ok, false);
  assert.equal(gate(body.replace('The previous assertion checked obsolete behavior and the replacement covers the new contract.', 'test test test test test test'), {removed_tests:true}).ok, false);
  assert.equal(gate(body, {removed_tests:true}).ok, true);
  assert.equal(gate(body, {changed_files:{'src/x.js':['real', 'private.com'].join('@')}}).ok, false);
  for (const separator of ['\\', '\\\\']) assert.equal(gate(body, {changed_files:{'src/x.js':['C:', 'Users', 'person', 'file'].join(separator)}}).ok, false);
  assert.deepEqual(gate(body, {changed_files:{'scripts/example.js':'safe'}}).sensitivePathsTouched, ['scripts/example.js']);
});

test('name status parser retains deleted and renamed sensitive sources', () => {
  const script = `import json
from scripts.pr_review_gate import parse_name_status, evaluate_pr
p, added = parse_name_status(b'D\\0.github/workflows/check.yml\\0R100\\0scripts/old.py\\0docs/new.py\\0')
r = evaluate_pr('', 'a'*40, '', changed_paths=p)
print(json.dumps([r['sensitivePathsTouched'], added]))`;
  const result = spawnSync(python, ['-c', script], {encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [['.github/workflows/check.yml','scripts/old.py'], ['docs/new.py']]);
});

test('review gate privacy scan accepts this test file', () => {
  const result = spawnSync(python, ['-c', 'import json,sys; from scripts.pr_review_gate import privacy; print(json.dumps(privacy(sys.stdin.read())))'], {input:readFileSync('tests/ci-governance.test.js', 'utf8'), encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), []);
});

test('bug report template exposes the optional Task ID field first', () => {
  const template = readFileSync('.github/ISSUE_TEMPLATE/bug_report.yml', 'utf8');
  assert.match(template, /^body:\r?\n  - type: input\r?\n    id: task_id\r?\n/m);
  assert.match(template, /label: Task ID \(optional\)/);
  assert.match(template, /placeholder: e\.g\. UI-01, DATA-02/);
  assert.ok(template.indexOf('id: task_id') < template.indexOf('id: observed'));
  assert.doesNotMatch(template.slice(template.indexOf('id: task_id'), template.indexOf('id: observed')), /required: true/);
});

test('installer reports HTTP 429 with Retry-After and --source-build without leftovers', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-429-')); t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const preload = path.join(root, 'mock-fetch.mjs');
  fs.writeFileSync(preload, `globalThis.fetch = async url => {
    const res = new Response('limited', {status: 429, headers: process.env.MOCK_RETRY_AFTER ? {'retry-after': process.env.MOCK_RETRY_AFTER} : {}});
    Object.defineProperty(res, 'url', {value: String(url)});
    return res;
  };\n`);
  const run = retryAfter => {
    const dir = path.join(root, 'out-' + (retryAfter ?? 'none').replace(/\W/g, '_'));
    const env = {...process.env}; delete env.MOCK_RETRY_AFTER; if (retryAfter) env.MOCK_RETRY_AFTER = retryAfter;
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, 'install.mjs', '--dir', dir, '--version', '0.1.18'], {encoding:'utf8', env});
    return {result, dir};
  };
  const retryCases = [
    ['120', /Retry-After: 120 seconds\./],
    ['00000120', /Retry-After: 120 seconds\./],
    ['31536000', /Retry-After: 31536000 seconds\./],
    ['31536001', null],
    ['-1', null],
    ['1.5', null],
    ['1e3', null],
    ['Wed, 21 Oct 2026 07:28:00 GMT', /Retry-After: Wed, 21 Oct 2026 07:28:00 GMT\./],
    ['Wednesday, 21-Oct-26 07:28:00 GMT', /Retry-After: Wed, 21 Oct 2026 07:28:00 GMT\./],
    ['Wed Oct 21 07:28:00 2026', /Retry-After: Wed, 21 Oct 2026 07:28:00 GMT\./],
    ['Wed, 32 Oct 2026 07:28:00 GMT', null],
    ['Thu, 21 Oct 2026 07:28:00 GMT', null],
    ['Wed, 21 Oct 2026 07:28:00 PST', null],
    ['2026-10-21T07:28:00Z', null],
    [undefined, null],
    ['bad\u0007value', null],
    ['120\u0007', null]
  ];
  for (const [header, expected] of retryCases) {
    const {result, dir} = run(header);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /429/);
    assert.match(result.stderr, /--source-build/);
    if (expected) assert.match(result.stderr, expected); else assert.doesNotMatch(result.stderr, /Retry-After:/);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});
