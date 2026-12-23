import {appendFileSync, readFileSync, writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:alpha|beta|rc)\.[1-9]\d*)?$/
const manifests = ['package.json', 'package-lock.json', 'plugin.json']

export function releaseVersion(version) {
  if (typeof version !== 'string' || !versionPattern.test(version)) {
    throw new Error('Expected X.Y.Z or X.Y.Z-{alpha,beta,rc}.N')
  }
  return {version, prerelease: version.startsWith('0.') || version.includes('-')}
}

export function releaseInfo(pkg, lock, plugin, tag) {
  const version = pkg.version
  const info = releaseVersion(version)
  if (lock.version !== version || lock.packages?.['']?.version !== version || plugin.version !== version) {
    throw new Error('Version mismatch across package.json, package-lock.json and plugin.json')
  }
  if (plugin.entries !== undefined) {
    const entries = plugin.entries
    if (!entries || typeof entries !== 'object' || Array.isArray(entries) ||
        Object.keys(entries).length !== 2 || entries.web !== 'dist/web.js' ||
        !Array.isArray(entries.styles) || entries.styles.length !== 1 || entries.styles[0] !== 'dist/styles.css') {
      throw new Error('Invalid plugin entries')
    }
  }
  if (plugin.repository !== undefined) {
    let repository
    try { repository = new URL(plugin.repository) } catch { throw new Error('Invalid plugin repository') }
    if (typeof plugin.repository !== 'string' || repository.protocol !== 'https:' ||
        repository.hostname !== 'github.com' || !/^\/[^/]+\/[^/]+\/?$/.test(repository.pathname) ||
        repository.username || repository.password || repository.port || repository.search || repository.hash) {
      throw new Error('Invalid plugin repository')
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
  const data = manifests.map(path => JSON.parse(readFileSync(path, 'utf8')))
  if (extra.length || !['check', 'set', 'notes'].includes(mode)) {
    throw new Error('Usage: release.mjs check [tag] | set VERSION | notes TAG')
  }
  if (mode === 'set') {
    releaseVersion(value)
    for (const item of data) item.version = value
    data[1].packages[''].version = value
    releaseInfo(...data)
    manifests.forEach((path, index) => writeFileSync(path, JSON.stringify(data[index], null, 2) + '\n'))
    return
  }
  const {version, prerelease} = releaseInfo(...data, value)
  if (mode === 'notes' && !value) throw new Error('Missing release tag')
  const notes = releaseNotes(readFileSync('CHANGELOG.md', 'utf8').replaceAll('\r\n', '\n'), version)
  if (mode === 'notes') {
    console.log(notes)
    if (process.env.GITHUB_SHA) console.log('\nCommit: `' + process.env.GITHUB_SHA + '`')
    console.log('\nInstallation and update instructions — [README.md](https://github.com/' +
      (process.env.GITHUB_REPOSITORY || 'cl4uneck/t3-usage-plugin') + '/blob/' + value + '/README.md#installation).')
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, 'prerelease=' + prerelease + '\n')
    }
  } else console.log('Release metadata OK: v' + version)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
