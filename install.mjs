#!/usr/bin/env node
import {execFileSync, spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {closeSync, copyFileSync, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {delimiter, dirname, join, resolve} from 'node:path'
import {pipeline} from 'node:stream/promises'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'

const root = dirname(fileURLToPath(import.meta.url))
const home = homedir()
const windows = process.platform === 'win32'
const repo = 'cl4uneck/t3-usage-plugin'
const upstream = 'https://github.com/pingdotgg/t3code.git'
const marker = '.t3-usage-monitor'
const validVersion = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9]+(?:[.-][a-zA-Z0-9]+)*)?$/

function output(command, args, options = {}) {
  try {
    return execFileSync(command, args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...options}).trim()
  } catch { return '' }
}

function matching(dir, pattern) {
  try { return readdirSync(dir).filter(name => pattern.test(name) && !/extensions/i.test(name)).sort().map(name => join(dir, name)) }
  catch { return [] }
}

function asarVersion(file) {
  // Electron's archive starts with a Pickle size and a Pickle JSON directory.
  const fd = openSync(file, 'r')
  try {
    function read(offset, size, limit) {
      if (!Number.isSafeInteger(size) || size < 1 || size > limit) throw new Error('Invalid ASAR size')
      const bytes = Buffer.alloc(size)
      if (readSync(fd, bytes, 0, size, offset) !== size) throw new Error('Incomplete ASAR')
      return bytes
    }
    const header = read(0, 16, 16)
    const json = read(16, header.readUInt32LE(12), 32 * 1024 * 1024)
    const entry = JSON.parse(json).files['package.json']
    return JSON.parse(read(8 + header.readUInt32LE(4) + Number(entry.offset), entry.size, 1024 * 1024)).version
  } finally { closeSync(fd) }
}

function appVersion(dir) {
  const resources = join(dir, 'resources')
  for (const file of [join(resources, 'app', 'package.json'), join(resources, 'package.json'), join(dir, 'package.json')]) {
    try {
      const version = JSON.parse(readFileSync(file, 'utf8')).version
      if (validVersion.test(version)) return version
    } catch { /* Packaged apps usually have only app.asar. */ }
  }
  try { return asarVersion(join(resources, 'app.asar')) } catch { return null }
}

function detectVersion() {
  if (windows) {
    function directoryVersion(dir) {
      if (!dir || /extensions/i.test(dir)) return
      const packaged = appVersion(dir)
      if (validVersion.test(packaged)) return packaged
      for (const file of matching(dir, /^T3 Code.*\.exe$/i)) {
        const info = output('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          '$v = (Get-Item -LiteralPath $env:T3_EXE).VersionInfo; $v.ProductVersion; $v.FileVersion'],
          {env: {...process.env, T3_EXE: file}})
        const version = info.match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0]
        if (validVersion.test(version)) return version
      }
    }
    const local = process.env.LOCALAPPDATA
    for (const base of [local && join(local, 'Programs'), local, process.env.ProgramFiles].filter(Boolean)) {
      for (const dir of matching(base, /^T3 Code/i)) {
        const version = directoryVersion(dir)
        if (version) return version
      }
    }
    const registry = output('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "try { $entries = @(Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match '^T3 Code' -and $_.DisplayName -notmatch 'Extensions' } | Select-Object InstallLocation,DisplayVersion); ConvertTo-Json -InputObject $entries -Compress } catch { '[]' }"])
    try {
      for (const entry of JSON.parse(registry)) {
        if (entry.InstallLocation && /extensions/i.test(entry.InstallLocation)) continue
        const version = directoryVersion(entry.InstallLocation)
        if (version) return version
        if (validVersion.test(entry.DisplayVersion)) return entry.DisplayVersion
      }
    } catch { /* Registry may be unavailable. */ }
  } else if (process.platform === 'darwin') {
    for (const base of ['/Applications', join(home, 'Applications')]) {
      for (const app of matching(base, /^T3 Code.*\.app$/)) {
        const version = output('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString',
          join(app, 'Contents', 'Info.plist')])
        if (validVersion.test(version)) return version
      }
    }
  } else {
    const apps = /^(?:t3[ -]?code)(?:[ .-]|$)/i
    const linuxVersion = text => text.replace('_nightly.', '-nightly.')
      .match(/\d+\.\d+\.\d+(?:-nightly[.-]\d+(?:\.\d+)?)?/)?.[0]
    for (const base of ['/opt', '/usr/lib', '/usr/local/lib', join(home, '.local/opt'), join(home, 'Applications')]) {
      for (const dir of matching(base, apps)) {
        const version = appVersion(dir) || linuxVersion(dir)
        if (validVersion.test(version)) return version
      }
    }
    for (const base of [join(home, '.local/share'), '/usr/local/share', '/usr/share']) {
      for (const file of matching(join(base, 'applications'), /t3[ -]?code.*\.desktop$/i)) {
        const entry = readFileSync(file, 'utf8')
        if (/^(?:Name|Exec)=.*extensions/im.test(entry)) continue
        const version = linuxVersion(entry.match(/^(?:Exec|X-AppImage-Version)=.*$/gm)?.join(' ') || '')
        if (version) return version
      }
    }
    for (const pkg of ['t3code', 't3-code', 't3code-nightly']) {
      const text = output('dpkg-query', ['-W', '-f=${Version}', pkg]) ||
        output('rpm', ['-q', '--qf', '%{VERSION}', pkg]) || output('pacman', ['-Q', pkg])
      const version = linuxVersion(text)
      if (version) return version
    }
  }
}

async function get(url) {
  const res = await fetch(url, {redirect: 'follow', signal: AbortSignal.timeout(300000)})
  if (new URL(res.url).protocol !== 'https:') throw new Error('Refusing insecure download redirect')
  if (res.status === 429) throw new Error(rateLimitMessage(url, res.headers.get('retry-after')))
  if (!res.ok) throw new Error('Download failed (' + res.status + '): ' + url)
  return res
}

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const fullWeekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const day3 = weekdays.join('|')
const mon3 = monthNames.join('|')
const time2 = '(\\d{2}):(\\d{2}):(\\d{2})'
// RFC 9110 HTTP-date: IMF-fixdate, obsolete RFC 850 and asctime. Each is matched strictly and
// built with Date.UTC, so Date.parse never sees untrusted text and rolled-over dates are rejected.
const httpDates = [
  [new RegExp('^(' + day3 + '), (\\d{2}) (' + mon3 + ') (\\d{4}) ' + time2 + ' GMT$'),
    m => [m[1], m[4], m[3], m[2], m[5], m[6], m[7]]],
  [new RegExp('^(' + fullWeekdays.join('|') + '), (\\d{2})-(' + mon3 + ')-(\\d{2}) ' + time2 + ' GMT$'),
    m => {
      // Two-digit years more than 50 years ahead belong to the past century.
      let year = 2000 + Number(m[4])
      if (year > new Date().getUTCFullYear() + 50) year -= 100
      return [m[1].slice(0, 3), year, m[3], m[2], m[5], m[6], m[7]]
    }],
  [new RegExp('^(' + day3 + ') (' + mon3 + ') ([ \\d]\\d) ' + time2 + ' (\\d{4})$'),
    m => [m[1], m[7], m[2], m[3].trim(), m[4], m[5], m[6]]]
]

function parseHttpDate(value) {
  for (const [pattern, fields] of httpDates) {
    const match = pattern.exec(value)
    if (!match) continue
    const [weekday, year, month, day, hour, minute, second] = fields(match)
    const parts = [Number(year), monthNames.indexOf(month), Number(day), Number(hour), Number(minute), Number(second)]
    const time = Date.UTC(...parts)
    const date = new Date(time)
    const actual = [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours(),
      date.getUTCMinutes(), date.getUTCSeconds()]
    return parts.every((part, i) => part === actual[i]) && weekdays[date.getUTCDay()] === weekday ? time : NaN
  }
  return NaN
}

// Retry-After is either delay-seconds or an HTTP-date. Echo only a validated, normalized value.
function rateLimitMessage(url, header) {
  const value = header?.trim()
  let wait = ''
  if (value && value.length <= 64 && /^\d+$/.test(value) && Number(value) <= 31_536_000) {
    wait = ' Retry-After: ' + Number(value) + ' seconds.'
  } else if (value && value.length <= 64) {
    const time = parseHttpDate(value)
    if (Number.isFinite(time)) wait = ' Retry-After: ' + new Date(time).toUTCString() + '.'
  }
  return 'Download rate-limited (HTTP 429): ' + url + '.' + wait +
    ' Wait and retry later, or run again with --source-build to build from T3 Code source instead.'
}

function extractZip(zip, dist) {
  const list = args => execFileSync(windows ? 'tar.exe' : 'unzip', [...args, zip],
    {encoding: 'utf8', maxBuffer: 16 * 1024 * 1024}).replace(/\r?\n$/, '').split(/\r?\n/)
  const paths = list(windows ? ['-tf'] : ['-Z1'])
  const modes = windows ? list(['-tvf']) : list(['-Z', '-l']).slice(2, -1)
  if (paths.length !== modes.length) throw new Error('Inconsistent ZIP listing')
  for (const [i, path] of paths.entries()) {
    const unsafeMode = windows ? !/^[-d]/.test(modes[i]) : /^l/.test(modes[i])
    if (!path || /[\\:\x00-\x1f]|^\/|(^|\/)\.\.(\/|$)/.test(path) || unsafeMode) {
      throw new Error('Unsafe ZIP entry: ' + path)
    }
  }
  mkdirSync(dist)
  if (windows) execFileSync('tar.exe', ['-xf', zip, '-C', dist])
  else execFileSync('unzip', ['-q', zip, '-d', dist])
}

async function latestRelease() {
  const releases = await (await get('https://api.github.com/repos/' + repo + '/releases')).json()
  return releases.find(item => !item.draft && /^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(item.tag_name) &&
    (!item.prerelease || item.tag_name.startsWith('v0.')))
}

async function downloadArchive(release, name, stage, target) {
  const asset = file => release.assets.find(item => item.name === file)
  if (!asset(name)) throw new Error('Missing release asset: ' + name)
  if (!asset('SHA256SUMS')) throw new Error('Missing SHA256SUMS for ' + name)
  const base = 'https://github.com/' + repo + '/releases/download/' + release.tag_name + '/'
  const sums = await (await get(base + 'SHA256SUMS')).text()
  const rows = sums.split(/\r?\n/).filter(row => row.endsWith('  ' + name))
  if (rows.length !== 1 || !/^[a-f0-9]{64}$/.test(rows[0].slice(0, -name.length - 2))) {
    throw new Error('Missing or ambiguous checksum for ' + name)
  }
  console.log('Downloading ' + name)
  const zip = join(stage, name)
  const hash = createHash('sha256')
  await pipeline((await get(base + name)).body, async function* (chunks) {
    for await (const chunk of chunks) {
      hash.update(chunk)
      yield chunk
    }
  }, createWriteStream(zip, {flags: 'wx'}))
  if (hash.digest('hex') !== rows[0].slice(0, 64)) throw new Error('SHA-256 mismatch for ' + name)
  extractZip(zip, join(stage, target))
}

function managedCompanion(dir) {
  const folder = join(dir, 'companion')
  const stat = lstatSync(folder, {throwIfNoEntry:false})
  if (!stat) return false
  const regular = name => lstatSync(join(folder, name), {throwIfNoEntry:false})?.isFile()
  if (!stat.isDirectory() || !regular(marker) || readFileSync(join(folder, marker), 'utf8') !== 'T3 Usage Monitor Companion\n' ||
      !lstatSync(join(folder, 'daemon'), {throwIfNoEntry:false})?.isDirectory() || !regular('daemon/index.js')) {
    throw new Error('Refusing to change an unmanaged companion folder: ' + folder)
  }
  return true
}

function uninstallCompanion(dir) {
  if (!managedCompanion(dir)) return console.log('Companion is not installed.')
  const folder = join(dir, 'companion')
  execFileSync(process.execPath, ['daemon/index.js', 'cleanup'], {cwd:folder, stdio:'inherit'})
  rmSync(folder, {recursive:true, maxRetries:3})
  console.log('Companion removed.')
}

function vitePlus(source) {
  const executable = windows ? 'vp.exe' : 'vp'
  const installed = output(windows ? 'where.exe' : 'which', [executable]).split(/\r?\n/)[0]
  if (installed) return installed
  const tools = join(home, '.t3-usage-monitor', 'tools')
  const libc = process.platform === 'linux' ? (process.report.getReport().header.glibcVersionRuntime ? '-gnu' : '-musl') : ''
  const platform = process.platform + '-' + process.arch + (windows ? '-msvc' : libc)
  const name = '@voidzero-dev/vite-plus-cli-' + platform
  const version = readFileSync(join(source, 'pnpm-workspace.yaml'), 'utf8')
    .match(/^  vite-plus: ["']?(\d+\.\d+\.\d+)/m)?.[1]
  if (!version) throw new Error('Install Vite+ (vp) to build this version of T3 Code.')
  const prefix = join(tools, version)
  const binary = join(prefix, 'node_modules', name, executable)
  if (!existsSync(binary)) {
    console.log('Installing private Vite+ ' + version)
    const npm = windows ? [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')] : []
    execFileSync(windows ? process.execPath : 'npm', [...npm, 'install', '--prefix', prefix,
      '--ignore-scripts', '--no-audit', '--no-fund', name + '@' + version], {stdio: 'inherit'})
  }
  return binary
}

function compareVersions(a, b) {
  function parts(version) {
    const [, core, pre] = /^(\d+\.\d+\.\d+)(?:-(.+))?$/.exec(version)
    // Both nightly-YYYYMMDD.N and nightly.YYYYMMDD.N use numeric date and build identifiers.
    return [core.split('.'), pre?.replace(/^nightly-(\d{8})\.(\d+)$/, 'nightly.$1.$2').split('.')]
  }
  const [left, preA] = parts(a)
  const [right, preB] = parts(b)
  function compare(x, y) {
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const n = /^\d+$/.test(x[i]), m = /^\d+$/.test(y[i])
      if (n !== m) return n ? -1 : 1
      const p = n ? BigInt(x[i]) : x[i], q = m ? BigInt(y[i]) : y[i]
      if (p !== q) return p < q ? -1 : 1
    }
    return x.length - y.length
  }
  return compare(left, right) || (preA && preB ? compare(preA, preB) : Number(!preA) - Number(!preB))
}

function sourceBuild(dir, version, stage) {
  const cache = join(dir, 'source.git')
  const git = (...args) => execFileSync('git', args, {stdio: 'inherit'})
  const tag = 'v' + version
  if (!existsSync(cache)) {
    git('clone', '--bare', '--depth', '1', '--branch', tag, '-c', 't3usagemonitor.made=yes', upstream, cache)
  } else {
    if (lstatSync(cache).isSymbolicLink() ||
        output('git', ['--git-dir', cache, 'config', '--local', '--get', 't3usagemonitor.made']) !== 'yes') {
      throw new Error('Refusing to update an unmanaged source directory: ' + cache)
    }
    git('--git-dir', cache, 'fetch', '--depth', '1', upstream, 'refs/tags/' + tag + ':refs/tags/' + tag)
  }
  // A disposable local clone shares cached objects and respects Git's Windows symlink handling.
  const source = join(stage, 'source')
  git('clone', '--shared', '--branch', tag, '-c', 't3usagemonitor.made=yes',
    '-c', 'core.longpaths=true', cache, source)
  const {supported, patches} = JSON.parse(readFileSync(join(root, 'patches/versions.json'), 'utf8'))
  const candidates = supported.filter(v => compareVersions(v, version) <= 0).sort((a, b) => compareVersions(b, a))
  const chosen = candidates.find(v => spawnSync('git', ['apply', '--check', join(root, patches[v])],
    {cwd: source, stdio: 'inherit'}).status === 0)
  if (!chosen) throw new Error('No compatible patch for T3 Code ' + version)
  if (chosen !== version) console.warn('Using older patch ' + chosen + ' for T3 Code ' + version + ' after a clean apply check.')
  execFileSync('git', ['apply', join(root, patches[chosen])], {cwd: source, stdio: 'inherit'})
  const web = join(source, 'apps/web')
  for (const file of ['usage-monitor.mjs', 'usage-monitor.css']) {
    copyFileSync(join(root, 'dist', file), join(web, 'src/components/usage-monitor', file))
  }
  const vp = vitePlus(source)
  const env = {...process.env, APP_VERSION: version, T3CODE_DESKTOP_UPDATE_REPOSITORY: 'pingdotgg/t3code',
    T3CODE_WEB_SOURCEMAP: 'false',
    PATH: dirname(vp) + delimiter + process.env.PATH}
  execFileSync(vp, ['i', '--frozen-lockfile', '--filter', '@t3tools/web...'], {cwd: source, env, stdio: 'inherit'})
  execFileSync(vp, ['build'], {cwd: web, env, stdio: 'inherit'})
  renameSync(join(web, 'dist'), join(stage, 'dist'))
}

function activate(dir, stage, withCompanion) {
  const next = join(stage, 'dist')
  const dist = join(dir, 'dist')
  const backup = join(stage, 'previous')
  const companion = join(dir, 'companion')
  const previousCompanion = join(stage, 'previous-companion')
  const replaceCompanion = withCompanion && managedCompanion(dir)
  if (!lstatSync(join(next, 'index.html')).isFile()) throw new Error('Missing frontend index.html')
  writeFileSync(join(next, marker), 'T3 Usage Monitor\n', {flag: 'wx'})
  const stat = lstatSync(dist, {throwIfNoEntry: false})
  if (stat) {
    const markerStat = !stat.isSymbolicLink() && stat.isDirectory() &&
      lstatSync(join(dist, marker), {throwIfNoEntry: false})
    if (!markerStat || markerStat.isSymbolicLink() || !markerStat.isFile()) {
      throw new Error('Refusing to replace an unmanaged folder: ' + dist)
    }
    renameSync(dist, backup)
  }
  try {
    if (replaceCompanion) renameSync(companion, previousCompanion)
    renameSync(next, dist)
    if (withCompanion) renameSync(join(stage, 'companion'), companion)
  }
  catch (error) {
    if (existsSync(previousCompanion)) renameSync(previousCompanion, companion)
    if (!existsSync(next)) renameSync(dist, next)
    if (existsSync(backup)) renameSync(backup, dist)
    throw error
  }
  if (existsSync(backup)) rmSync(backup, {recursive: true})
  if (replaceCompanion) rmSync(previousCompanion, {recursive:true})
  if (withCompanion) console.log('Optional companion installed (stopped): ' + companion)
  const commands = windows ? [['clip.exe']] : process.platform === 'darwin' ? [['pbcopy']] :
    [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']]
  const copied = commands.some(([cmd, ...args]) => spawnSync(cmd, args, {
    input: windows ? Buffer.from(dist, 'utf16le') : dist, stdio: ['pipe', 'ignore', 'ignore']
  }).status === 0)
  console.log('Custom Frontend folder' + (copied ? ' (copied)' : '') + ': ' + dist)
  console.log('1. Open View -> Use Custom Frontend... in T3 Code and paste the folder path.')
  console.log('2. Choose Trust and Use.')
  console.log('3. To undo, select View -> Restore Bundled Frontend.')
}

async function main() {
  const {values, positionals} = parseArgs({allowPositionals: true, options: {
    dir: {type: 'string'}, version: {type: 'string'}, 't3-version': {type: 'string'},
    'with-companion': {type:'boolean'}, 'uninstall-companion': {type:'boolean'},
    'source-build': {type: 'boolean'}, help: {type: 'boolean', short: 'h'}
  }})
  if (values.help) return console.log('node install.mjs [--version 0.1.18] [--dir PATH] [--source-build] [--with-companion | --uninstall-companion]')
  const dir = resolve(values.dir || process.env.T3_USAGE_MONITOR_DIR || join(home, 't3code-usage-monitor'))
  const withCompanion = values['with-companion']
  if (withCompanion && values['uninstall-companion']) throw new Error('Choose one companion action.')
  if ((withCompanion || values['uninstall-companion']) && Number(process.versions.node.split('.')[0]) < 22)
    throw new Error('The companion requires Node.js 22 or later.')
  if (values['uninstall-companion']) return uninstallCompanion(dir)
  const version = (values.version || values['t3-version'] || positionals[0] ||
    process.env.T3_CODE_VERSION || detectVersion() || '').replace(/^v/, '')
  if (positionals.length > 1 || !validVersion.test(version)) {
    throw new Error('Specify your installed T3 Code version, for example --version 0.1.18 or T3_CODE_VERSION=0.1.18.')
  }
  console.log('Installing Usage Monitor for T3 Code ' + version)
  mkdirSync(dir, {recursive: true})
  const stage = mkdtempSync(join(dir, '.install-'))
  try {
    const release = !values['source-build'] || withCompanion ? await latestRelease() : null
    if (withCompanion) {
      if (!release) throw new Error('No compatible companion release.')
      const name = 't3-usage-monitor-companion-' + release.tag_name + '.zip'
      await downloadArchive(release, name, stage, 'companion')
      const folder = join(stage, 'companion')
      const pkg = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
      if (pkg.name !== 't3-usage-monitor-companion' || 'v' + pkg.version !== release.tag_name ||
          !lstatSync(join(folder, 'daemon/index.js')).isFile() || !lstatSync(join(folder, 'daemon/mcp.js')).isFile())
        throw new Error('Invalid companion package.')
      writeFileSync(join(folder, marker), 'T3 Usage Monitor Companion\n', {flag:'wx'})
    }
    const frontend = release && 't3-usage-monitor-frontend-' + release.tag_name + '-t3-' + version + '.zip'
    if (!values['source-build'] && release?.assets.some(asset => asset.name === frontend)) {
      await downloadArchive(release, frontend, stage, 'dist')
    } else {
      console.log('Building the frontend from T3 Code source.')
      sourceBuild(dir, version, stage)
    }
    activate(dir, stage, withCompanion)
  } finally {
    if (existsSync(join(stage, 'previous')) || existsSync(join(stage, 'previous-companion')))
      console.error('Previous installation preserved in ' + stage)
    else rmSync(stage, {recursive: true, force: true, maxRetries: 3})
  }
}

await main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
