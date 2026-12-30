import test,{before,after} from 'node:test'
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
import {buildSync} from 'esbuild'
import {chromium} from 'playwright-core'
import {mountHost,checkBurst} from './host.mjs'
import {TABS} from '../src/grid.js'
import {createHistoryStore,decodeHistoryStore,mergeHistoryBuckets} from '../src/historyStore.js'

let browser
before(async()=>{browser=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined,headless:true})})
after(async()=>{await browser?.close()})

async function fixture(t) {
  const page=await browser.newPage({viewport:{width:710,height:1100},timezoneId:'UTC'})
  const errors=[]
  page.setDefaultTimeout(4500)
  page.on('pageerror',error=>errors.push(error.message))
  t.after(async()=>{await page.close();assert.deepEqual(errors,[])})
  return page
}
const button=(page,name)=>page.getByRole('button',{name,exact:true})
const tab=(page,id)=>page.locator('[data-tab="'+id+'"]').click()
const state=page=>page.evaluate(()=>window.metrics())
const history=async page=>{
  const raw=await page.evaluate(()=>readStored('history-v1-test'))
  return raw===null?null:decodeHistoryStore(raw)
}

// Exercise the source against a clipped chat column without rebuilding the release bundle.
const chatFixture=buildSync({stdin:{resolveDir:process.cwd(),loader:'jsx',contents:`
  import React from 'react'
  import {createRoot} from 'react-dom/client'
  import {UsageMonitorOverlay} from './src/overlay.jsx'
  localStorage.setItem('t3-usage-monitor:prefs-v2',JSON.stringify({lang:'en',checkUpdates:false}))
  const root=createRoot(document.querySelector('#root'))
  const providers=['codex','pi','opencode','cursor'].map((driver,i)=>({
    driver,instanceId:driver,displayName:i?'Profile '+i:' cOdEx ',enabled:true,
    usageLimits:i===0?null:{checkedAt:new Date().toISOString(),windows:[
      {id:'5h',kind:'session',usedPercent:20},{id:'7d',kind:'weekly',usedPercent:30}
    ]}
  }))
  root.render(<UsageMonitorOverlay environmentId="chat" providers={providers} contextWindow={{usedPercentage:25}}/>)
  window.teardown=()=>root.unmount()
`},bundle:true,write:false,define:{'process.env.NODE_ENV':'"production"'}}).outputFiles[0].text

async function chatPage(t) {
  const page=await fixture(t)
  const origin='https://monitor.test/'
  await page.route(origin,route=>route.fulfill({contentType:'text/html',body:`<!doctype html>
    <style>
      body {margin:0;--workspace-topbar-height:40px}
      [data-chat-header] {display:flex;align-items:center;height:var(--workspace-topbar-height);-webkit-app-region:drag}
      [data-workspace-titlebar-controls] {position:fixed;right:12px;top:0;width:112px;height:40px}
      [contenteditable],textarea {position:fixed;bottom:12px;left:12px}
    </style>
    <div data-workspace-titlebar-controls></div>
    <div style="height:40px;overflow:hidden">
      <header data-chat-header><div style="min-width:0;flex:1;overflow:clip">Thread title</div>
        <div data-usage-monitor-slot></div>
      </header>
    </div>
    <textarea aria-label="Other input" style="left:300px"></textarea>
    <div contenteditable="true">Chat composer</div><div id="root"></div>`}))
  await page.goto(origin)
  await page.addStyleTag({path:'src/styles.css'})
  await page.addScriptTag({content:chatFixture})
  await page.locator('[data-usage-monitor-slot] .tm-pill').waitFor()
  return page
}

test('compact bar fits the header, floats while dragging or positioned, and docks again on reset',async t=>{
  const page=await chatPage(t)
  const pill=page.locator('[data-chat-header] .tm-pill')
  const chipCount=await pill.locator('.tm-chip').count()
  assert.ok(chipCount>0)
  await page.setViewportSize({width:1280,height:850})
  await page.waitForFunction(n=>document.querySelectorAll('[data-chat-header] .tm-chip').length>n,chipCount)
  for(const width of [1280,410]){
    await page.setViewportSize({width,height:850})
    if(width===410)await page.waitForFunction(()=>document.querySelectorAll('[data-chat-header] .tm-chip').length===1)
    const box=await pill.boundingBox()
    assert.ok(box.y>=0&&box.y+box.height<=40&&Math.abs(box.y+box.height/2-20)<1)
    assert.ok(box.x+box.width<=(await page.locator('[data-workspace-titlebar-controls]').boundingBox()).x)
    assert.deepEqual(await pill.evaluate(el=>[getComputedStyle(el).flexWrap,getComputedStyle(el).webkitAppRegion,el.scrollWidth<=el.clientWidth]),['nowrap','no-drag',true])
  }
  await page.setViewportSize({width:710,height:1100})
  await pill.locator('.tm-chip').first().click()
  const panel=page.locator('.tm-overlay .tm-panel')
  assert.equal((await panel.boundingBox()).y,46)
  assert.equal(await page.locator('header .tm-panel').count(),0)
  await button(page,'Settings').click()
  await button(page,'Drag mode').click()
  await page.locator('.tm-overlay .tm-pill').waitFor()
  const drag=await page.locator('.tm-drag-bar').boundingBox()
  await page.mouse.move(drag.x+12,drag.y+10)
  await page.mouse.down()
  await page.mouse.move(drag.x+40,drag.y+35)
  await page.mouse.up()
  await button(page,'Done').click()
  await button(page,'Collapse').click()
  await page.locator('.tm-overlay .tm-pill').click()
  await button(page,'Settings').click()
  await button(page,'Reset position').click()
  await button(page,'Collapse').click()
  await pill.waitFor()
  await page.locator('[data-usage-monitor-slot]').evaluate(el=>el.remove())
  await page.locator('[data-chat-header] > .tm-header-dock .tm-pill').waitFor()
  await page.locator('[data-chat-header]').evaluate(el=>el.remove())
  await page.locator('.tm-overlay .tm-pill').waitFor()
  await page.evaluate(()=>{
    const header=document.createElement('header')
    header.dataset.chatHeader=''
    document.body.prepend(header)
  })
  await page.locator('.tm-header-dock .tm-pill').waitFor()
  await page.evaluate(()=>teardown())
  assert.equal(await page.locator('.tm-header-dock').count(),0)
})

test('Escape restores the last chat editor after a chip click and outside clicks keep their own focus',async t=>{
  const page=await chatPage(t)
  const editor=page.locator('[contenteditable=true]')
  const chip=page.locator('.tm-pill .tm-chip').first()
  await editor.focus()
  await chip.click()
  await page.keyboard.press('Escape')
  await chip.waitFor()
  await page.keyboard.type('!')
  assert.ok(await editor.evaluate(el=>document.activeElement===el&&el.textContent.includes('!')))
  await chip.click()
  await page.locator('textarea').click()
  await chip.waitFor()
  assert.ok(await page.locator('textarea').evaluate(el=>document.activeElement===el))
  await chip.click()
  await page.locator('textarea').evaluate(el=>el.remove())
  await page.keyboard.press('Escape')
  await chip.waitFor()
  assert.ok(await editor.evaluate(el=>document.activeElement===el))
  await editor.evaluate(el=>el.remove())
  await chip.click()
  await page.keyboard.press('Escape')
  await chip.waitFor()
  assert.ok(await page.evaluate(()=>document.activeElement.matches('.tm-pill button')))
})

test('Accounts separates metadata from controls and shows driver and group names only once',async t=>{
  const page=await chatPage(t)
  await page.locator('.tm-chip').first().click()
  await tab(page,'accounts')
  const empty=page.locator('.tm-tracked section').filter({hasText:'Codex'})
  assert.equal(await empty.locator('header em').count(),0)
  assert.equal(await empty.locator('small').innerText(),'No quota data')
  const actions=empty.locator('.tm-account-actions')
  const show=actions.getByRole('checkbox',{name:/Show · codex/i})
  assert.ok(await show.isChecked())
  assert.deepEqual(await show.evaluate(el=>{
    const style=getComputedStyle(el.closest('label'))
    return [style.display,style.alignItems,style.gap]
  }),['flex','center','6px']) // A flex item blockifies its inline-flex display.
  const meta=await empty.locator('small').boundingBox()
  assert.ok((await actions.boundingBox()).x>=meta.x+meta.width+12)
  assert.ok(await button(actions,'Remove profile snapshot').isVisible())
  const account=page.locator('.tm-tracked section').filter({hasText:'Profile 1'})
  assert.equal(await account.locator('header em').innerText(),'Profile 1')
  assert.equal(await account.locator('.tm-pool').first().evaluate(el=>getComputedStyle(el).display),'inline-flex')
  assert.ok(await account.locator('.tm-pool input').first().isChecked())
  assert.deepEqual(await account.locator('.tm-reading > span:first-child').allTextContents(),['5h','7d'])
})

test('offline Monitor renders every tab, account filters, run metrics and full history without network access',async t=>{
  const page=await fixture(t)
  const requests=[]
  page.on('request',request=>{if(/^https?:/.test(request.url()))requests.push(request.url())})
  await page.goto(pathToFileURL('build/demo.html').href)
  assert.deepEqual(await page.locator('nav button').evaluateAll(nodes=>nodes.map(n=>n.dataset.tab)),TABS)
  await button(page,'Refresh').click()
  assert.equal(await page.locator('.tm-popout').count(),0)
  await tab(page,'accounts')
  await page.locator('.tm-account-active .tm-favorite').click()
  await tab(page,'overview')
  await page.getByLabel('Account',{exact:true}).selectOption('favorites')
  assert.equal(await page.locator('.tm-list section').count(),1)
  await page.getByLabel('Account',{exact:true}).selectOption('multiInstance')
  await page.getByRole('checkbox',{name:'Personal'}).check()
  assert.equal(await page.locator('.tm-list em').innerText(),'Personal')
  await tab(page,'history')
  for(const range of ['Day','Week','Month','7 d','30 d','90 d','24 h']) {
    await button(page,range).click()
    const count=await page.locator('.tm-bars div').count()
    if(/^[0-9]/.test(range))assert.equal(count,parseInt(range))
    else assert.ok(count>0)
  }
  await tab(page,'agents')
  assert.match(await page.locator('.tm-tps').first().innerText(),/12/)
  assert.match(await page.locator('.tm-ttft').first().innerText(),/500 ms/)
  await tab(page,'report')
  await page.locator('.tm-diagnostics').waitFor()
  assert.deepEqual(requests,[])
})

test('overlay has no idle history work, survives 500 chat updates and releases subscriptions and timers on ten unmounts',async t=>{
  const page=await fixture(t)
  await mountHost(page)
  await checkBurst(page,'compact')
  await page.locator('.tm-pill').click()
  await checkBurst(page,'overview')
  assert.equal((await state(page)).history,0)
  assert.equal(await history(page),null)
  await button(page,'Настройки').click()
  await page.getByLabel('Набор виджетов').selectOption('spending')
  await button(page,'Закрыть').click()
  await page.waitForFunction(()=>metrics().subscriptions===1)
  await button(page,'Настройки').click()
  await button(page,'Скрыть: history-summary').click()
  await button(page,'Закрыть').click()
  await page.waitForFunction(()=>metrics().subscriptions===0)
  const inactive=await state(page)
  await checkBurst(page,'disabled widget')
  await tab(page,'agents')
  assert.equal((await state(page)).history,inactive.history)
  await tab(page,'history')
  await page.waitForFunction(()=>metrics().subscriptions===1)
  await checkBurst(page,'history')
  await tab(page,'accounts')
  await page.waitForFunction(()=>metrics().subscriptions===0)
  await page.evaluate(()=>teardown())
  for(let i=0;i<10;i++) {
    await page.evaluate(()=>mount())
    await page.locator('.tm-pill').click()
    await tab(page,'history')
    await page.waitForFunction(()=>metrics().subscriptions===1)
    await page.evaluate(()=>teardown())
    const {timers,subscriptions}=await state(page)
    assert.deepEqual({timers,subscriptions},{timers:0,subscriptions:0})
  }
})

test('secondary window shares one live history subscription and one clock',async t=>{
  const page=await fixture(t)
  await mountHost(page)
  await page.evaluate(()=>{
    Object.defineProperty(window,'documentPictureInPicture',{value:undefined})
    writeStored('prefs-v2',{...readStored('prefs-v2'),enableSecondaryWindow:true,lang:'en'})
  })
  await page.locator('.tm-pill').click()
  await tab(page,'history')
  const [popup]=await Promise.all([page.waitForEvent('popup'),button(page,'Open pop-out').click()])
  popup.setDefaultTimeout(4500)
  await popup.locator('.tm-backup-actions').waitFor()
  assert.equal(await popup.locator('main').innerText(),await page.locator('main').innerText())
  assert.equal((await state(page)).subscriptions,1)
  assert.equal((await state(page)).timers,1)
  await button(popup,'7 d').click()
  assert.equal(await button(page,'7 d').getAttribute('aria-pressed'),'true')
  await button(page,'Collapse').click()
  assert.equal((await state(page)).subscriptions,1)
  await popup.close()
  await page.waitForFunction(()=>metrics().subscriptions===0)
  await page.evaluate(()=>teardown())
})

test('Forever persists, migrates the legacy journal and exposes yearly and all-time charts',async t=>{
  const page=await fixture(t)
  const now=Date.now()
  const legacy=mergeHistoryBuckets(createHistoryStore({environmentId:'test'}),[
    {day:new Date(now-86400000).toISOString().slice(0,10),provider:'codex',output:42}
  ],{observedAt:now})
  await mountHost(page,{initialStore:{'history-v1-test':legacy}})
  await page.evaluate(()=>writeStored('prefs-v2',{...readStored('prefs-v2'),lang:'en'}))
  await page.locator('.tm-pill').click()
  await button(page,'Settings').click()
  await page.getByLabel('History retention').selectOption('forever')
  assert.equal(await page.evaluate(()=>readStored('prefs-v2').historyRetentionDays),null)
  assert.match(await page.locator('.tm-history-storage').innerText(),/Compact storage [\d.]+ KB .*48 hours.*90 days.*year/)
  await button(page,'Close').click()
  await tab(page,'history')
  await page.waitForFunction(()=>readStored('history-v1-test')?.v===2&&readStored('history-v1-test').r===null)
  assert.deepEqual((await history(page)).entries,legacy.entries)
  for(const name of ['1y','All']) {
    await button(page,name).click()
    assert.equal(await button(page,name).getAttribute('aria-pressed'),'true')
    assert.equal(await page.locator('.tm-bars > div').count(),1)
    if(name==='1y') {
      assert.match(await page.locator('.tm-chart').innerText(),/monthly/)
      assert.match(await page.locator('.tm-xaxis').innerText(),/\d{2}\.\d{4}/)
    }
  }
  await button(page,'Settings').click()
  assert.equal(await page.getByLabel('History retention').inputValue(),'forever')
  await page.evaluate(()=>teardown())
})

test('live history persists scoped readings, validates backups and rolls back failed writes',async t=>{
  const page=await fixture(t)
  await mountHost(page)
  await page.evaluate(()=>{
    const at=new Date(Date.now()-60000).toISOString()
    const bucket={day:at.slice(0,10),hourStart:at,model:'model',provider:'codex',output:42,costUsd:1}
    window.mockUsage={environments:[{environmentId:'test',summary:{buckets:[bucket]}},
      {environmentId:'other',summary:{buckets:[{...bucket,output:8000}]}}]}
    writeStored('prefs-v2',{...readStored('prefs-v2'),lang:'en'})
  })
  await page.locator('.tm-pill').click()
  await button(page,'Settings').click()
  await page.getByLabel('History retention').selectOption('30d')
  await button(page,'Close').click()
  await tab(page,'history')
  await page.waitForFunction(()=>readStored('history-v1-test')?.rows.length===1)
  const initial=await history(page)
  assert.equal(initial.retentionDays,30)
  assert.equal(initial.entries[0].output,42)
  const restore=async data=>{
    await page.locator('input[type=file]').setInputFiles({name:'backup.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(data))})
    await page.waitForFunction(()=>document.querySelector('[role=status]')&&document.querySelector('input[type=file]').files.length===0)
  }
  await restore({...initial,exportedAt:Date.now(),environmentId:'other'})
  assert.match(await page.getByRole('status').innerText(),/failed/i)
  assert.deepEqual(await history(page),initial)
  const backup={...initial,exportedAt:Date.now(),entries:[{...initial.entries[0],model:'stored'}]}
  await restore(backup)
  await page.waitForFunction(()=>readStored('history-v1-test').rows.length===2)
  const committed=await history(page)
  await page.evaluate(()=>{Storage.prototype.setItem=()=>{throw new DOMException('Full','QuotaExceededError')}})
  await restore({...backup,entries:[{...backup.entries[0],model:'rollback'}]})
  await page.getByText(/Restore failed/).waitFor()
  assert.deepEqual(await history(page),committed)
  assert.equal(await page.locator('.tm-model').count(),2)
  await button(page,'Settings').click()
  await page.locator('.tm-storage-warning').waitFor()
  await button(page,'Clear').click()
  assert.equal(await page.locator('.tm-storage-warning').count(),0)
  await page.evaluate(()=>teardown())
})

test('refresh, active account and run events reach the panel, blocked pop-outs and failures expose no private text',async t=>{
  const page=await fixture(t)
  await mountHost(page)
  await page.evaluate(()=>{
    teardown()
    writeStored('prefs-v2',{lang:'en',checkUpdates:false})
    const {React,createRoot,flushSync,UsageMonitorOverlay}=ctrl
    const root=createRoot(document.body.appendChild(document.createElement('div')))
    window.dispose=()=>root.unmount()
    window.calls=0
    Object.defineProperty(window,'documentPictureInPicture',{value:undefined})
    window.open=()=>null
    flushSync(()=>root.render(React.createElement(UsageMonitorOverlay,{
      environmentId:'live',activeAccountId:'chosen',providerInstanceId:'other',
      providers:[{driver:'codex',instanceId:'chosen',displayName:'Private fixture'}],
      onRefreshUsage:async()=>{window.calls++;throw Error('hidden@example.invalid /home/private/fixture Bearer private-data')},
      runEvents:[{kind:'total',runId:'root',tokens:700,model:'Live example',outputTokens:10,
        startedAt:0,firstContentTokenAt:100,completedAt:2000,chunks:10}]
    })))
  })
  await page.locator('.tm-pill').click()
  assert.equal(await page.locator('.tm-popout').count(),0)
  await button(page,'Refresh').click()
  await page.getByText('Refresh failed').waitFor()
  assert.equal(await page.evaluate(()=>calls),1)
  await tab(page,'accounts')
  assert.match(await page.locator('[aria-current=true]').innerText(),/Private fixture/)
  await tab(page,'agents')
  assert.equal(await page.locator('.tm-ttft').innerText(),'TTFT 100 ms')
  await button(page,'Settings').click()
  await page.getByLabel(/Enable pop-out/).check()
  await button(page,'Close').click()
  await button(page,'Open pop-out').click()
  await page.getByText('Pop-out blocked').waitFor()
  await tab(page,'report')
  assert.ok(await button(page,'Download JSON').isDisabled())
  await button(page,'Preview redacted JSON').click()
  const json=await page.locator('.tm-diagnostics-preview').innerText()
  assert.deepEqual(JSON.parse(json).entries.map(e=>e.code),['REFRESH_FAILED','POPOUT_BLOCKED'])
  assert.doesNotMatch(json,/hidden|example|private|fixture|bearer|chosen|\/home/i)
  assert.ok(await button(page,'Download JSON').isEnabled())
  await button(page,'Clear log').click()
  assert.equal(await page.locator('.tm-diagnostics-preview').count(),0)
  await page.evaluate(()=>dispose())
})
