import {appendFileSync, existsSync, readFileSync, writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:alpha|beta|rc)\.[1-9]\d*)?$/
const frontendPath = 't3/usage-monitor.json'
const versionPath = 'src/version.js'
const repository = 'https://github.com/cl4uneck/t3-usage-plugin'

function frontendUrl(version, t3Version) {
  return repository + '/releases/download/v' + version + '/t3-usage-monitor-frontend-v' + version + '-t3-' + t3Version + '.zip'
}

export function releaseVersion(version) {
  if (typeof version !== 'string' || !versionPattern.test(version)) {
    throw new Error('Expected X.Y.Z or X.Y.Z-{alpha,beta,rc}.N')
  }
  return {version, prerelease: version.startsWith('0.') || version.includes('-')}
}

export function companionArchive(version) {
  return 't3-usage-monitor-companion-v' + releaseVersion(version).version + '.zip'
}

export function releaseInfo(pkg, lock, frontend, tag) {
  if (typeof frontend === 'string' && tag === undefined) {
    tag = frontend
    frontend = undefined
  }
  const version = pkg.version
  const info = releaseVersion(version)
  if (lock.version !== version || lock.packages?.['']?.version !== version ||
      (frontend?.version !== undefined && frontend.version !== version)) {
    throw new Error('Version mismatch across package metadata and Custom Frontend')
  }
  if (frontend !== undefined) {
    const supported = frontend?.t3Versions
    if (frontend?.repo !== repository || frontend?.install?.type !== 'github-release' ||
        !Array.isArray(supported) || !supported.length ||
        !supported.every(v => typeof v === 'string' && versionPattern.test(v)) ||
        !supported.some(v => frontend.install.url === frontendUrl(version, v))) {
      throw new Error('Invalid Custom Frontend repository, T3 versions or release URL')
    }
  }
  if (tag !== undefined && tag !== 'v' + version) throw new Error('Expected tag v' + version)
  return info
}

export function releaseNotes(changelog, version) {
  const sections = changelog.split(/^## /m).slice(1)
  const matches = sections.filter(section => section.startsWith('[' + version + ']\n'))
  if (matches.length !== 1) throw new Error('Expected one CHANGELOG section ## [' + version + ']')
  const notes = matches[0].slice(matches[0].indexOf('\n')).trim()
  if (!notes) throw new Error('Empty release notes')
  return notes
}

function main([mode, value, ...extra]) {
  const manifests = ['package.json', 'package-lock.json']
  if (existsSync(frontendPath)) manifests.push(frontendPath)
  const data = manifests.map(path => JSON.parse(readFileSync(path, 'utf8')))
  if (extra.length || !['check', 'set', 'notes'].includes(mode)) {
    throw new Error('Usage: release.mjs check [tag] | set VERSION | notes TAG')
  }
  if (mode === 'set') {
    releaseVersion(value)
    const [pkg, lock, frontend] = data
    if (frontend !== undefined) {
      releaseInfo(pkg, lock, frontend)
      const t3Version = frontend.t3Versions.find(v => frontend.install.url === frontendUrl(pkg.version, v))
      frontend.install.url = frontendUrl(value, t3Version)
      if (frontend.version !== undefined) frontend.version = value
    }
    pkg.version = lock.version = lock.packages[''].version = value
    releaseInfo(...data)
    manifests.forEach((path, index) => writeFileSync(path, JSON.stringify(data[index], null, 2) + '\n'))
    writeFileSync(versionPath, "export const APP_VERSION = '" + value + "'\n")
    return
  }
  const {version, prerelease} = releaseInfo(data[0], data[1], data[2], value)
  if (existsSync(versionPath)) {
    const match = readFileSync(versionPath, 'utf8').match(/export\s+const\s+APP_VERSION\s*=\s*['"]([^'"]+)['"]/)
    if (!match || match[1] !== version) {
      throw new Error('APP_VERSION mismatch in ' + versionPath + ': expected ' + version + ', found ' + (match?.[1] ?? 'none'))
    }
  }
  if (mode === 'notes' && !value) throw new Error('Missing release tag')
  const notes = releaseNotes(readFileSync('CHANGELOG.md', 'utf8').replaceAll('\r\n', '\n'), version)
  if (mode === 'notes') {
    console.log(notes)
    console.log('\nOptional companion (Node.js 22 or later) — `' + companionArchive(version) + '`.')
    if (process.env.GITHUB_SHA) console.log('\nCommit: `' + process.env.GITHUB_SHA + '`')
    console.log('\nInstallation and updates: [README.md](https://github.com/' +
      (process.env.GITHUB_REPOSITORY || 'cl4uneck/t3-usage-plugin') + '/blob/' + value + '/README.md).')
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, 'prerelease=' + prerelease + '\n')
    }
  } else console.log('Release metadata OK: v' + version)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
