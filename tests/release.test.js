import {publish} from '../scripts/publish.mjs'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {releaseInfo, releaseNotes, companionArchive} from '../scripts/release.mjs'
import {APP_VERSION} from '../src/version.js'

function files(version) {
  const repo='https://github.com/cl4uneck/t3-usage-plugin'
  return [{version}, {version, packages: {'': {version}}}, {
    repo,t3Versions:['0.1.18'],install:{type:'github-release',
      url:repo+'/releases/download/v'+version+'/t3-usage-monitor-frontend-v'+version+'-t3-0.1.18.zip'}
  }]
}

test('Custom Frontend metadata is optional and must match when present',()=>{
  const [pkg,lock,frontend]=files('0.3.0')
  assert.equal(releaseInfo(pkg,lock).version,'0.3.0')
  assert.equal(releaseInfo(pkg,lock,frontend,'v0.3.0').version,'0.3.0')
  assert.equal(releaseInfo(pkg,lock,'v0.3.0').version,'0.3.0')
  for(const invalid of [null,{}, {...frontend,repo:'https://example.com'}, {...frontend,t3Versions:['0.1.19']},
    {...frontend,install:{...frontend.install,url:frontend.install.url.replace('v0.3.0','v0.2.0')}}]) {
    assert.throws(()=>releaseInfo(pkg,lock,invalid),/Invalid Custom Frontend/)
  }
})

test('only exact version tags are accepted, 0.x and staged builds are previews', () => {
  for (const v of ['0.2.0','1.0.0-alpha.1','1.0.0-beta.2','1.0.0-rc.10','1.2.3']) {
    assert.equal(releaseInfo(...files(v), 'v'+v).prerelease, v !== '1.2.3')
  }
  for (const v of ['01.0.0','1.0','1.0.0-rc.0','1.0.0-beta.01','1.0.0+abc','v1.0.0','1.0.0x']) {
    assert.throws(() => releaseInfo(...files(v)))
  }
  for (const tag of ['1.0.0', 'v1.0.1', 'v1.0.0-rc.1', '']) {
    assert.throws(() => releaseInfo(...files('1.0.0'), tag), /Expected tag/)
  }
})

test('every version field including lockfile root must match', () => {
  for (const index of [0, 1, 2, 3]) {
    const inputs = files('0.1.0')
    const field = [...inputs,inputs[1].packages['']][index]
    field.version = '0.2.0'
    assert.throws(() => releaseInfo(...inputs), /Version mismatch/)
  }
})

test('release notes exclude pending and adjacent versions and fail on ambiguous entries', () => {
  const entry = '## [0.2.0]\n\n### Added\n- Панель\n'
  const log = '## [Unreleased]\nnext\n' + entry + '## [0.1.0]\nold'
  assert.equal(releaseNotes(log,'0.2.0'), '### Added\n- Панель')
  for (const bad of ['', entry+entry, '## [0.2.0]\n\n## [0.1.0]\nold']) {
    assert.throws(() => releaseNotes(bad,'0.2.0'))
  }
})

function fixture() {
  const tag = 'v0.3.0', sha = 'a'.repeat(40)
  const files = ['t3-usage-monitor-module-'+tag+'.zip','t3-usage-monitor-frontend-'+tag+'-t3-0.1.18.zip',
    't3-usage-monitor-companion-'+tag+'.zip','usage-monitor.json','demo.html','agents.png','compact.png',
    'history.png','providers.png','quotas.png']
  const draft = {id: 10, tag_name: tag, prerelease: true, draft: true, body: 'Commit: `'+sha+'`',
    assets: [...files,'SHA256SUMS'].map((name,id) => ({name,id,size:1,state:'uploaded'}))}
  const state = {draft, sha, writes: 0}
  state.run = () => publish(tag, sha, (path, ...args) => {
    if (path.startsWith('releases?')) return JSON.stringify([[draft]])
    if (path.startsWith('commits/')) return JSON.stringify({sha:state.sha})
    if (path.startsWith('releases/assets/')) {
      const id = Number(path.split('/').at(-1))
      const hash = data => createHash('sha256').update(data).digest('hex')
      const contents = files.map(name => name === 'usage-monitor.json' ? JSON.stringify({
        t3Versions:['0.1.18'], install:{type:'github-release',
          url:'https://github.com/cl4uneck/t3-usage-plugin/releases/download/'+tag+'/'+files[1],
          sha256:state.mismatchedManifest ? '0'.repeat(64) : hash(files[1])}
      }) : name)
      const sums = files.map((name,index) => hash(contents[index])+'  '+name+'\n').join('')
      return Buffer.from(id===state.damagedAsset?'damaged':contents[id] ?? (state.corrupt ? 'broken' : sums))
    }
    assert.equal(path, 'releases/10')
    if (!args.length) return JSON.stringify(draft)
    assert.deepEqual(args, ['--method','PATCH','-F','draft=false','-F','prerelease=true'])
    state.writes++
    return JSON.stringify({html_url:'published'})
  })
  return state
}

test('publication updates exactly one matching verified draft', () => {
  assert.equal(companionArchive('1.0.0-rc.1'),'t3-usage-monitor-companion-v1.0.0-rc.1.zip')
  const state = fixture()
  assert.equal(state.run(), 'published')
  assert.equal(state.writes, 1)
})

test('publication rejects a manifest with a mismatched frontend checksum', () => {
  const state = fixture()
  state.mismatchedManifest = true
  assert.throws(state.run, /Frontend manifest does not match a verified release archive/)
  assert.equal(state.writes, 0)
})

test('rejected release never sends a write request', () => {
  for (const change of [
    s => s.draft.draft = false, s => s.sha = 'b'.repeat(40), s => s.draft.prerelease = false,
    s => s.draft.body = '', s => s.draft.assets.pop(), s => s.corrupt = true,
    s => s.draft.assets.splice(1,1), s => s.damagedAsset = 0, s => s.damagedAsset = 1,
    s => s.draft.assets.splice(2,1), s => s.damagedAsset = 2
  ]) {
    const state = fixture()
    change(state)
    assert.throws(state.run)
    assert.equal(state.writes, 0)
  }
})

test('APP_VERSION matches package.json and is embedded in dist/usage-monitor.mjs', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(APP_VERSION, pkg.version)
  const bundle = readFileSync(new URL('../dist/usage-monitor.mjs', import.meta.url), 'utf8')
  assert.ok(bundle.includes('"' + APP_VERSION + '"') || bundle.includes("'" + APP_VERSION + "'"))
  assert.ok(!bundle.includes('"0.3.0"') && !bundle.includes("'0.3.0'"))
})
