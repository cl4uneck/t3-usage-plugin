// Run from reviewed main. Only download data from the release, never execute it.
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {releaseVersion} from './release.mjs'

function api(path, ...args) {
  return execFileSync('gh', ['api', 'repos/' + process.env.GH_REPO + '/' + path, ...args],
    {maxBuffer: 32 * 1024 * 1024})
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
  const files = ['t3-usage-monitor-' + tag + '.zip', 'demo.html',
    'agents.png', 'compact.png', 'history.png', 'providers.png', 'quotas.png']
  if (draft.assets.length !== files.length + 1) throw new Error('Unexpected asset count')
  function download(name) {
    const asset = draft.assets.find(item => item.name === name)
    if (!asset || asset.state !== 'uploaded' || !asset.size) throw new Error('Missing asset: ' + name)
    return request('releases/assets/' + asset.id, '-H', 'Accept: application/octet-stream')
  }
  const sums = files.map(name =>
    createHash('sha256').update(download(name)).digest('hex') + '  ' + name + '\n').join('')
  if (download('SHA256SUMS').toString() !== sums) throw new Error('Checksum mismatch')
  const path = 'releases/' + draft.id
  const current = get(path)
  check(current)
  const assetIds = release => release.assets.map(a => a.id).sort().join(',')
  if (current.updated_at !== draft.updated_at || assetIds(current) !== assetIds(draft)) {
    throw new Error('Draft changed during verification')
  }
  if (get('commits/refs/tags/' + tag).sha !== commit) throw new Error('Tag moved')
  return get(path, '--method', 'PATCH', '-F', 'draft=false', '-F', 'prerelease=' + prerelease).html_url
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(publish(process.env.TAG, process.env.COMMIT))
}
