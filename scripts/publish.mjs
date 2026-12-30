// Run from reviewed main. Only download data from the release, never execute it.
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {releaseVersion, companionArchive} from './release.mjs'

function api(path, ...args) {
  return execFileSync('gh', ['api', 'repos/' + process.env.GH_REPO + '/' + path, ...args],
    {maxBuffer: 256 * 1024 * 1024})
}

export function publish(tag, commit, request = api) {
  if (!/^v/.test(tag) || !/^[0-9a-f]{40}$/.test(commit)) throw new Error('Invalid tag or SHA')
  const {prerelease} = releaseVersion(tag.slice(1))
  const get = (...args) => JSON.parse(request(...args))
  // Drafts are visible with write access through the list endpoint.
  const matches = get('releases?per_page=100', '--paginate', '--slurp').flat()
    .filter(item => item.tag_name === tag)
  if (matches.length !== 1 || !matches[0].draft) throw new Error('Expected one draft')
  const draft = matches[0]
  const check = release => {
    if (!release.draft || release.tag_name !== tag || release.prerelease !== prerelease ||
        !release.body?.includes('Commit: `' + commit + '`')) throw new Error('Draft metadata mismatch')
  }
  check(draft)
  const prefix = 't3-usage-monitor-frontend-' + tag + '-t3-'
  const required = new Set(['t3-usage-monitor-module-' + tag + '.zip', companionArchive(tag.slice(1)), 'usage-monitor.json',
    'demo.html', 'agents.png', 'compact.png', 'history.png', 'providers.png', 'quotas.png'])
  function download(name) {
    const asset = draft.assets.find(item => item.name === name)
    if (!asset || asset.state !== 'uploaded' || !asset.size) throw new Error('Missing asset: ' + name)
    return request('releases/assets/' + asset.id, '-H', 'Accept: application/octet-stream')
  }
  const sums = download('SHA256SUMS').toString('utf8')
  const files = new Map()
  for (const line of sums.replace(/\n$/, '').split('\n')) {
    const match = /^([a-f0-9]{64})  ([a-zA-Z0-9_.-]+)$/.exec(line)
    if (!match) throw new Error('Invalid SHA256SUMS line')
    const [, hash, name] = match
    const frontend = name.startsWith(prefix) && /^\d+\.\d+\.\d+(?:-[\w.-]+)?\.zip$/.test(name.slice(prefix.length))
    if (files.has(name) || (!required.has(name) && !frontend)) throw new Error('Unexpected asset: ' + name)
    files.set(name, hash)
    required.delete(name)
  }
  if (required.size || draft.assets.length !== files.size + 1) throw new Error('Unexpected release assets')
  for (const [name, hash] of files) {
    const data = download(name)
    if (createHash('sha256').update(data).digest('hex') !== hash) {
      throw new Error('Checksum mismatch: ' + name)
    }
    if (name === 'usage-monitor.json') {
      const {install, t3Versions} = JSON.parse(data)
      const base = 'https://github.com/cl4uneck/t3-usage-plugin/releases/download/' + tag + '/'
      if (install?.type !== 'github-release' || !Array.isArray(t3Versions) || !t3Versions.some(version => {
        const file = prefix + version + '.zip'
        return install.url === base + file && files.has(file) && install.sha256 === files.get(file)
      })) throw new Error('Frontend manifest does not match a verified release archive')
    }
  }
  const path = 'releases/' + draft.id
  const current = get(path)
  check(current)
  const assetIds = release => JSON.stringify(release.assets.map(a =>
    [a.id, a.name, a.state, a.size, a.updated_at]).sort((a, b) => a[0] - b[0]))
  if (current.updated_at !== draft.updated_at || assetIds(current) !== assetIds(draft)) {
    throw new Error('Draft changed during verification')
  }
  if (get('commits/refs/tags/' + tag).sha !== commit) throw new Error('Tag moved')
  return get(path, '--method', 'PATCH', '-F', 'draft=false', '-F', 'prerelease=' + prerelease).html_url
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(publish(process.env.TAG, process.env.COMMIT))
}
