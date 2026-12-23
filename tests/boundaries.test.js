import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync,readdirSync} from 'node:fs'
const read=file=>readFileSync(file,'utf8')

test('T3 API 8 manifest has only the reviewed permissions and UI entries',()=>{
  const manifest=JSON.parse(read('plugin.json'))
  assert.equal(manifest.apiVersion,8)
  assert.deepEqual(manifest.permissions.slice().sort(),['agent','t3-internals','ui'])
  assert.deepEqual(manifest.entries,{web:'dist/web.js',styles:['dist/styles.css']})
  assert.equal(manifest.repository,'https://github.com/cl4uneck/t3-usage-plugin')
})
test('only T3 adapters access host APIs, no send or network operations',()=>{
  for(const file of readdirSync('src',{recursive:true}).filter(f=>/\.jsx?$/.test(f))) {
    const source=read('src/'+file)
    if(!['host.jsx','extension.jsx'].includes(file)) assert.doesNotMatch(source,/\bhost\s*(?:\.|\[)/,file)
    assert.doesNotMatch(source,/\b(?:useSend|XMLHttpRequest|WebSocket|EventSource)\s*\(/,file)
    if(file!=='updates.js') assert.doesNotMatch(source,/\bfetch\s*\(/,file)
    if(['model.js','forecast.js','tracking.js','quotas.js','i18n.js'].includes(file))
      assert.doesNotMatch(source,/(?:from\s*|import\s*\(?)['"]react(?:\/[^'"]*)?['"]|\b(?:window|document|localStorage)\s*\./,file)
    if(['host.jsx','extension.jsx'].includes(file)) assert.doesNotMatch(source,/(?:from\s*|import\s*\(?)['"][^'"]*(?:demo\.js|preview\.jsx)['"]/,file)
  }
  const urls=read('src/updates.js').match(/https?:\/\/[^'"`\s]+/g) ?? []
  assert.ok(urls.length>0)
  for(const url of urls) assert.equal(new URL(url).origin+new URL(url).pathname,'https://api.github.com/repos/cl4uneck/t3-usage-plugin/releases')
})
test('built web bundle excludes demonstration data',()=>{
  if(existsSync('dist/web.js')) assert.equal(/Демонстрационные данные|Оркестратор|Проверка кода|Studio/.test(read('dist/web.js')),false,'demo marker in dist/web.js')
})

test('compact bar opts out of Electron dragging and uses a slim layout',()=>{
  const css=read('src/styles.css')
  assert.match(css,/\.tm-panel,\.tm-bar,\.tm-drag-bar[^\{]+\{-webkit-app-region:no-drag;app-region:no-drag\}/)
  assert.match(css,/\.tm-bar \{padding:2px 4px;gap:2px/)
})
