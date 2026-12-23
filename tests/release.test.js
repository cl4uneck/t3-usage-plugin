import {publish} from '../scripts/publish.mjs'
import {createHash} from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import {releaseInfo, releaseNotes} from '../scripts/release.mjs'

function files(version) {
  return [{version}, {version, packages: {'': {version}}}, {version}]
}

test('release metadata validates dist entries and GitHub repository',()=>{
  const inputs=files('0.2.0')
  const plugin=inputs[2]
  plugin.entries={web:'dist/web.js',styles:['dist/styles.css']}
  plugin.repository='https://github.com/cl4uneck/t3-usage-plugin'
  assert.equal(releaseInfo(...inputs).version,'0.2.0')
  for(const entries of [{web:'web.js',styles:['styles.css']},
    {web:'dist/web.js',styles:['dist/styles.css'],extra:'dist/extra.js'}]) {
    assert.throws(()=>releaseInfo(inputs[0],inputs[1],{...plugin,entries}),/entries/)
  }
  for(const repository of ['bad','http://github.com/cl4uneck/t3-usage-plugin',
    'https://example.com/cl4uneck/t3-usage-plugin','https://github.com/cl4uneck',
    'https://github.com/cl4uneck/t3-usage-plugin?x=1']) {
    assert.throws(()=>releaseInfo(inputs[0],inputs[1],{...plugin,repository}),/repository/)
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
  const tag = 'v0.2.0', sha = 'a'.repeat(40)
  const files = ['t3-usage-monitor-v0.2.0.zip','demo.html','agents.png','compact.png',
    'history.png','providers.png','quotas.png']
  const draft = {id: 10, tag_name: tag, prerelease: true, draft: true, body: 'Commit: `'+sha+'`',
    assets: [...files,'SHA256SUMS'].map((name,id) => ({name,id,size:1,state:'uploaded'}))}
  const state = {draft, sha, writes: 0}
  const sums = files.map(name => createHash('sha256').update(name).digest('hex')+'  '+name+'\n').join('')
  state.run = () => publish(tag, sha, (path, ...args) => {
    if (path.startsWith('releases?')) return JSON.stringify([[draft]])
    if (path.startsWith('commits/')) return JSON.stringify({sha:state.sha})
    if (path.startsWith('releases/assets/')) {
      const id = Number(path.split('/').at(-1))
      return Buffer.from(files[id] ?? (state.corrupt ? 'broken' : sums))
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
  const state = fixture()
  assert.equal(state.run(), 'published')
  assert.equal(state.writes, 1)
})

test('rejected release never sends a write request', () => {
  for (const change of [
    s => s.draft.draft = false, s => s.sha = 'b'.repeat(40), s => s.draft.prerelease = false,
    s => s.draft.body = '', s => s.draft.assets.pop(), s => s.corrupt = true
  ]) {
    const state = fixture()
    change(state)
    assert.throws(state.run)
    assert.equal(state.writes, 0)
  }
})
