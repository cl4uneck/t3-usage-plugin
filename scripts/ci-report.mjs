import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const paths = ['dist/usage-monitor.mjs', 'dist/usage-monitor.css', 'artifacts/demo.html', 'artifacts/t3-usage-monitor-module.zip', 'artifacts/t3-usage-monitor-companion.zip'];
export function artifactInfo(root = process.cwd()) {
  return paths.flatMap(p => { try { const b = fs.readFileSync(path.join(root, p)); return [{path:p, sha256:createHash('sha256').update(b).digest('hex'), sizeBytes:b.length}]; } catch (error) { if (error.code === 'ENOENT') return []; throw error; } });
}
export function createReport({commitSha, branch, checks, artifacts = [], platform = os.platform(), nodeVersion = process.version, generatedAt = new Date().toISOString()}) {
  return {schemaVersion:1, commitSha, branch, os:platform, nodeVersion, generatedAt, checks, artifacts, overallStatus: checks.length && checks.every(c => c.status === 'pass') ? 'pass' : 'fail'};
}
export function checkFromOutcome(name, command, outcome) {
  const status = outcome === 'success' ? 'pass' : 'fail';
  return {name, command, status, exitCode: outcome === 'success' ? 0 : null, durationMs: null, failureReason: status === 'pass' ? null : `Workflow step ${outcome || 'not run'}`};
}
function git(...args) { return execFileSync('git', args, {encoding:'utf8'}).trim(); }
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    let checks = JSON.parse(process.env.CI_REPORT_CHECKS || '[]');
    if (process.argv.includes('--cross-os')) {
      const py = process.platform === 'win32' ? 'python' : 'python3';
      const commands = [
        ['dependencies', 'npm ci'], ['browser', process.platform === 'linux' ? 'npx --no-install playwright-core install --with-deps chromium' : 'npx --no-install playwright-core install chromium'], ['version', 'npm run version:check'], ['build', 'npm run build'],
        ['tests', 'npm test'], ['module ZIP', py+' scripts/verify_zip.py --type module'],
        ['companion ZIP', py+' scripts/verify_zip.py --type companion'], ['privacy', 'node scripts/verify-privacy.mjs'],
        ['contract dependencies', `${py} -m pip install jsonschema==4.26.0`],
        ['contracts', `${py} scripts/monitor_contracts.py`], ['node installer syntax', 'node --check install.mjs'],
        ...(process.platform === 'win32' ? [['PowerShell installer syntax', 'pwsh -NoProfile -Command "$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path install.ps1), [ref]$null, [ref]$e); if ($e) { $e; exit 1 }"']] : [['shell installer syntax', 'bash -n install.sh']]),
      ];
      checks = commands.map(([name, command]) => {
        const start = Date.now();
        const result = spawnSync(command, {shell: true, stdio: 'inherit'});
        const exitCode = result.status;
        return {name, command, status: exitCode === 0 ? 'pass' : 'fail', exitCode, durationMs: Date.now() - start, failureReason: exitCode === 0 ? null : (result.error?.message || `Command exited ${exitCode ?? 'without an exit code'}`)};
      });
    } else checks = checks.map(c => c.outcome === undefined ? c : checkFromOutcome(c.name, c.command, c.outcome));
    const report = createReport({commitSha:git('rev-parse', 'HEAD'), branch:process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || git('rev-parse', '--abbrev-ref', 'HEAD'), checks, artifacts:artifactInfo()});
    const result = JSON.stringify(report, null, 2) + '\n';
    const index = process.argv.indexOf('--out');
    if (index >= 0) { if (!process.argv[index + 1]) throw new Error('--out requires a path'); fs.writeFileSync(process.argv[index + 1], result); } else process.stdout.write(result);
    if (process.argv.includes('--cross-os') && report.overallStatus === 'fail') process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
