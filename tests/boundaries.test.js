import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync,readdirSync} from 'node:fs'
const read=file=>readFileSync(file,'utf8')

test('Custom Frontend has no extension manifest or global APIs',()=>{
  assert.equal(readdirSync('.').some(file=>/^plugin\.json$/i.test(file)),false)
  assert.equal(existsSync('src/extension.jsx'),false)
  for(const file of readdirSync('src',{recursive:true}).filter(f=>/\.jsx?$/.test(f))) {
    const source=read('src/'+file)
    assert.doesNotMatch(source,/\bhost\s*(?:\?\.|\.|\[)/,file)
    assert.doesNotMatch(source,/\b(?:useSend|XMLHttpRequest|WebSocket|EventSource)\s*\(/,file)
    if(file!=='updates.js') assert.doesNotMatch(source,/\bfetch\b/,file)
    assert.doesNotMatch(source,/(?:from\s*|import\s*\(?)['"]\.\.\/(?:core|daemon)(?:\/|['"])/,file)
    if(['model.js','forecast.js','tracking.js','quotas.js','i18n.js','format.js','updates.js','historyStore.js','runs.js','grid.js','diagnostics.js','version.js'].includes(file))
      assert.doesNotMatch(source.replace(/^\s*\/\/.*$/gm,''),/(?:from\s*|import\s*\(?)['"]react(?:\/[^'"]*)?['"]|\b(?:window|document|localStorage)\b/,file)
    if(!['preview.jsx','demo.js'].includes(file)) assert.doesNotMatch(source,/(?:from\s*|import\s*\(?)['"][^'"]*(?:demo\.js|preview\.jsx)['"]/,file)
  }
  const urls=read('src/updates.js').match(/https?:\/\/[^'"`\s]+/g) ?? []
  assert.ok(urls.length>0)
  for(const url of urls) assert.equal(new URL(url).origin+new URL(url).pathname,'https://api.github.com/repos/cl4uneck/t3-usage-plugin/releases')
})
test('ES module uses external React, includes Lucide notices and excludes demo fixtures',async()=>{
  const source=read('dist/usage-monitor.mjs')
  assert.match(source,/from\s*["']react["']/)
  assert.match(source,/Lucide Icons/)
  assert.doesNotMatch(source,/Демонстрационные данные|Оркестратор|Проверка кода|Studio|GPT-6\.3 Astra/)
  const overlay=await import('../dist/usage-monitor.mjs')
  assert.equal(typeof overlay.UsageMonitorOverlay,'function')
  assert.equal(overlay.default,overlay.UsageMonitorOverlay)
})

test('native theme tokens retain standalone colors',()=>{
  const css=read('dist/usage-monitor.css')
  assert.equal(css,read('src/styles.css').replaceAll('\r\n','\n'))
  for(const [name,token,dark,light] of [
    ['bg','popover','#17191e','#ffffff'],['surface','card','#1e2128','#f5f6f8'],
    ['stroke','border','#30343d','#d9dde6'],['text','foreground','#f0f2f7','#151922'],
    ['sub','muted-foreground','#a1a9bb','#4a5365'],['danger-color','destructive','#ff828e','#b41d2e']
  ]) for(const color of [dark,light]) assert.ok(css.includes('--'+name+': var(--'+token+', '+color+')'))
})

test('compact bar opts out of Electron dragging and uses a slim layout',()=>{
  const css=read('src/styles.css')
  assert.match(css,/\.tm-panel,\.tm-bar,\.tm-drag-bar[^\{]+\{-webkit-app-region:no-drag;app-region:no-drag\}/)
  assert.match(css,/\.tm-bar \{padding:2px 4px;gap:2px/)
})
