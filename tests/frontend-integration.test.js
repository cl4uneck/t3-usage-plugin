import test,{before,after} from 'node:test'
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright-core'
import {mountHost,checkBurst} from './host.mjs'
import {TABS} from '../src/grid.js'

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
const history=page=>page.evaluate(()=>readStored('history-v1-test'))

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
  await page.waitForFunction(()=>readStored('history-v1-test')?.entries.length===1)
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
  await page.waitForFunction(()=>readStored('history-v1-test').entries.length===2)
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
