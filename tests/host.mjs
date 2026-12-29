import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {buildSync} from 'esbuild'

const currentVersion=JSON.parse(readFileSync('package.json','utf8')).version
const nextVersion=currentVersion.replace(/\d+$/,n=>Number(n)+1)
const esc=s=>s.replaceAll('.','\\.')

const fixture=buildSync({stdin:{contents:`
  import React from 'react'
  import {createRoot} from 'react-dom/client'
  import {flushSync} from 'react-dom'
  import {UsageMonitorOverlay} from './dist/usage-monitor.mjs'
  window.ctrl={React,createRoot,flushSync,UsageMonitorOverlay}
`,resolveDir:process.cwd()},bundle:true,write:false,define:{'process.env.NODE_ENV':'"production"'}}).outputFiles[0].text

export async function mountHost(page, options={}) {
  // A routed, secure origin gives the fixture real localStorage without a server.
  const origin='https://monitor.test/'
  await page.route(origin,route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ru"><body></body></html>'}),{times:1})
  await page.goto(origin)
  await page.addStyleTag({path:'dist/usage-monitor.css'})
  await page.addScriptTag({content:fixture})
  await page.evaluate(options=>{
    const {React,createRoot,flushSync,UsageMonitorOverlay}=window.ctrl
    const container=document.body.appendChild(document.createElement('div'))
    let root,providers=[],providersByEnvironment,writes=0,reads=0,history=0,subscriptions=0,fetchCalls=0
    let releaseStatus=options.releaseStatus??200,releasePayload=options.releasePayload??[]
    let contextWindow={usedPercentage:16.3,usedTokens:163000,maxTokens:1000000}
    window.setContext=value=>{contextWindow=value;render()}
    const intervals=new Set(),prefix='t3-usage-monitor:'
    localStorage.clear()
    for(const [key,value] of Object.entries(options.initialStore??{})) localStorage.setItem(prefix+key,JSON.stringify(value))
    const {getItem,setItem}=Storage.prototype
    Storage.prototype.getItem=function(key){reads++;return getItem.call(this,key)}
    Storage.prototype.setItem=function(key,value){writes++;return setItem.call(this,key,value)}
    window.readStored=(key,fallback=null)=>JSON.parse(getItem.call(localStorage,prefix+key)??'null')??fallback
    window.writeStored=(key,value)=>{
      const newValue=JSON.stringify(value)
      setItem.call(localStorage,prefix+key,newValue)
      window.dispatchEvent(new StorageEvent('storage',{storageArea:localStorage,key:prefix+key,newValue}))
    }
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}})
    if(options.fastTimeout) {const original=window.setTimeout.bind(window);window.setTimeout=(fn,ms,...args)=>original(fn,ms===15000?250:ms,...args)}
    const start=window.setInterval.bind(window),stop=window.clearInterval.bind(window)
    window.setInterval=(fn,ms,...args)=>{const id=start(fn,ms,...args);intervals.add(id);return id}
    window.clearInterval=id=>{intervals.delete(id);stop(id)}
    window.setMockReleases=(status,payload)=>{releaseStatus=status;releasePayload=payload}
    window.fetch=async(_url,init)=>{
      fetchCalls++
      if(releaseStatus==='pending') return new Promise((resolve,reject)=>{
        window.pendingSignal=init.signal
        window.finishFetch=()=>resolve({ok:true,json:async()=>structuredClone(releasePayload)})
        window.failFetch=()=>reject(new Error('delayed failure'))
      })
      if(releaseStatus==='error') throw new Error('synthetic fetch failure')
      return {ok:releaseStatus>=200&&releaseStatus<300,status:releaseStatus,json:async()=>structuredClone(releasePayload)}
    }
    window.metrics=()=>({writes,reads,history,subscriptions,timers:intervals.size,fetchCalls})
    function useUsageView(input) {
      history++
      window.usageInput=input
      if(window.failUsage) throw new Error('synthetic history fault')
      React.useEffect(()=>{subscriptions++;return ()=>{subscriptions--}},[input])
      return window.mockUsage??{environments:[],isPending:false}
    }
    window.mount=()=>{root=createRoot(container);render()}
    window.refresh=(enabled,usedPercent=31,stale=usedPercent===31,checkedAt=Date.now()-(stale?60000:30000),resetsAt)=>{
      window.setProviders([{instanceId:'A',driver:'codex',displayName:'Fixture',enabled,
        usageLimits:enabled?{checkedAt:new Date(checkedAt).toISOString(),windows:[{id:'5h',kind:'session',usedPercent,resetsAt}]}:null}])
    }
    window.setProviders=value=>{
      providers=value
      providersByEnvironment=options.disableInternals?null:new Map([['test',providers]])
      if(providersByEnvironment) {
        const get=providersByEnvironment.get.bind(providersByEnvironment)
        providersByEnvironment.get=key=>{reads++;return get(key)}
      }
      render()
    }
    window.burst=()=>{
      const before=metrics(),times=[]
      for(let i=0;i<500;i++) {const t=performance.now();render(i);times.push(performance.now()-t)}
      return {before,after:metrics(),p95:times.sort((a,b)=>a-b)[474]}
    }
    window.hideChat=()=>render(0,true)
    window.teardown=()=>{flushSync(()=>root.unmount());root=null}
    function render(i=0,embedded=false) {
      flushSync(()=>root.render(React.createElement(UsageMonitorOverlay,{
        environmentId:'test',providerInstanceId:'A',providersByEnvironment,providers:providersByEnvironment?null:providers,
        model:'fixture-model',embedded,useUsageView:options.disableAgentUsage?null:useUsageView,
        builtForT3Version:options.builtForT3Version,runningT3Version:options.runningT3Version,
        working:i%2===0,runStatus:String(i),contextWindow:contextWindow&&{...contextWindow}
      })))
    }
    root=createRoot(container)
    window.refresh(true,31,false)
  },options)
  await page.locator('.tm-pill').waitFor()
  await page.waitForFunction(()=>metrics().fetchCalls>0)
  if(options.releaseStatus!=='pending') await page.waitForFunction(()=>readStored('update-check-v1',null)!==null)
  assert.match(await page.locator('.tm-context').innerText(),/Context/)
  await page.locator('.tm-context').click()
  assert.equal(await page.locator('.tm-panel').count(),1)
  assert.match(await page.locator('.tm-panel footer').innerText(),/163K \/ 1M \(16\.3%\)/)
  assert.equal(await page.locator('.tm-panel footer i').isVisible(),true)
  await page.getByRole('button',{name:'Settings',exact:true}).click()
  await page.getByLabel('Language').selectOption('ru')
  assert.equal(await page.evaluate(()=>readStored('prefs-v2').lang),'ru')
  await page.getByRole('button',{name:'\u0417\u0430\u043a\u0440\u044b\u0442\u044c',exact:true}).click()
  assert.equal(await page.getByRole('button',{name:'\u041a\u0432\u043e\u0442\u044b',exact:true}).count(),1)
  await page.getByRole('button',{name:'\u0421\u0432\u0435\u0440\u043d\u0443\u0442\u044c',exact:true}).click()
  assert.equal(await page.locator('.tm-pill').evaluate(el=>getComputedStyle(el).webkitAppRegion),'no-drag')
  assert.ok((await page.locator('.tm-pill').boundingBox()).height<40)
}

export async function checkBurst(page,label) {
  const {before,after,p95}=await page.evaluate(()=>window.burst())
  for(const key of ['reads','writes','history','subscriptions','timers'])
    assert.equal(after[key],before[key],`${label}: unrelated updates changed ${key}`)
  assert.equal(after.timers,1)
  console.log(label,'500 updates, no extra reads/writes, synthetic p95 ms',p95.toFixed(2))
}

export async function checkLifecycle(page) {
  const click=name=>page.getByRole('button',{name,exact:true}).click()
  const checkFocus=async()=>assert.equal(await page.evaluate(()=>document.activeElement.matches('.t3-monitor button')),true)
  const pill=page.locator('.tm-pill')
  assert.equal((await page.evaluate(()=>metrics())).history,0)
  assert.equal(await pill.locator('svg').count()>0,true)
  assert.match(await pill.innerText(),/69%/)
  assert.match(await pill.innerText(),/Контекст/)
  assert.equal((await pill.innerText()).match(/Контекст/g)?.length,1)
  await checkBurst(page,'compact')
  await page.evaluate(version=>writeStored('update-check-v1',{status:'ok',checkedAt:Date.now(),
    latest:{version,tag:'v'+version,prerelease:true,checkedAt:Date.now()}}),nextVersion)
  await pill.locator('.tm-update-btn').click()
  await page.locator('.tm-settings').waitFor()
  assert.match(await page.locator('.tm-updates').innerText(),new RegExp('v'+esc(nextVersion)))
  await click('Скрыть')
  await click('Свернуть')
  assert.equal(await page.locator('.tm-panel').count(),0)
  await pill.click({position:{x:2,y:2}})
  await checkBurst(page,'quotas')
  const driver=page.getByLabel('Провайдер',{exact:true}),account=page.getByLabel('Аккаунт',{exact:true})
  for(const opener of [pill.locator('.tm-chip'),pill.getByRole('button',{name:'Открыть монитор'})]) {
    await driver.selectOption('codex')
    await account.selectOption('A')
    assert.equal(await driver.inputValue(),'codex')
    assert.equal(await account.inputValue(),'A')
    await click('Свернуть')
    await opener.click()
    assert.equal(await driver.inputValue(),'all')
    assert.equal(await account.inputValue(),'all')
  }
  for(let i=0;i<3;i++) {
    await click('Расход')
    await page.waitForFunction(()=>metrics().subscriptions===1)
    if(i===0) {
      await checkBurst(page,'history')
      const input=await page.evaluate(()=>window.usageInput)
      assert.equal(input.resolution,'hour')
      assert.equal(Date.parse(input.untilTime)-Date.parse(input.sinceTime),86400000)
      await click('7 д')
      assert.equal(await page.evaluate(()=>window.usageInput.resolution),'day')
      await click('24 ч')
    }
    await click('Квоты')
    await page.waitForFunction(()=>metrics().subscriptions===0)
  }
  await page.evaluate(()=>{window.failUsage=true})
  await click('Расход')
  await page.getByRole('alert').waitFor()
  await page.evaluate(()=>{window.failUsage=false})
  await click('Повторить')
  await page.waitForFunction(()=>metrics().subscriptions===1)
  await click('Квоты')
  await page.waitForFunction(()=>metrics().subscriptions===0)
  await page.evaluate(()=>{Object.defineProperty(document,'hidden',{value:true,configurable:true});document.dispatchEvent(new Event('visibilitychange'))})
  await page.waitForFunction(()=>metrics().timers===0)
  await page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'))})
  await page.waitForFunction(()=>metrics().timers===1)
  await page.mouse.click(1,1)
  await pill.waitFor()
  await page.evaluate(()=>{
    const input=document.body.appendChild(document.createElement('textarea'))
    input.dataset.testid='chat-input'
    input.style.cssText='position:fixed;bottom:16px;left:16px'
  })
  const chat=page.getByTestId('chat-input')
  await click('Открыть монитор')
  await chat.click()
  await pill.waitFor()
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(resolve)))
  await page.keyboard.type('hey')
  assert.ok(await pill.isVisible())
  assert.ok(await chat.evaluate(el=>document.activeElement===el))
  assert.equal(await chat.inputValue(),'hey')
  await click('Открыть монитор')
  await page.keyboard.press('Escape')
  await pill.waitFor()
  assert.ok(await chat.evaluate(el=>document.activeElement===el))
  await click('Открыть монитор')
  await click('Настройки')
  for(const [label,size] of [['S','sm'],['M','md'],['L','lg']]) {
    await click(label)
    assert.equal(await page.locator('.t3-monitor').evaluate((el,size)=>el.classList.contains('tm-size-'+size),size),true)
  }
  await page.getByLabel('Прозрачность').fill('75')
  assert.equal(await page.evaluate(()=>readStored('prefs-v2').opacity),75)
  const provider=page.getByRole('group',{name:'Видимые провайдеры'}).getByRole('checkbox').first()
  await provider.uncheck()
  assert.deepEqual(await page.evaluate(()=>readStored('prefs-v2').hiddenDrivers),['codex'])
  await click('Свернуть')
  assert.doesNotMatch(await pill.innerText(),/Fixture|Codex|69%/i)
  await click('Открыть монитор')
  await click('Настройки')
  await provider.check()
  await page.getByLabel('\u0418\u043d\u0442\u0435\u0440\u0432\u0430\u043b \u043e\u043f\u0440\u043e\u0441\u0430').selectOption('120000')
  assert.equal(await page.evaluate(()=>readStored('prefs-v2').pollIntervalMs),120000)
  await page.keyboard.press('Escape')
  await page.locator('.tm-tools').waitFor()
  await checkFocus()
  await click('Настройки')
  await click('Перемещение')
  await page.getByRole('button',{name:'Готово'}).focus()
  await page.keyboard.press('Escape')
  await page.locator('.tm-settings').waitFor()
  await checkFocus()
  await click('Перемещение')
  await page.locator('[data-drag-mode="true"]').waitFor()
  const drag=page.locator('[data-drag-mode="true"]').first()
  const box=await drag.boundingBox()
  assert.ok(box)
  await page.mouse.move(box.x+20,box.y+20)
  await page.mouse.down()
  await page.mouse.move(box.x+70,box.y+60,{steps:5})
  await page.mouse.up()
  await click('Готово')
  await page.locator('.tm-settings').waitFor()
  await checkFocus()
  assert.ok(await page.evaluate(()=>readStored('prefs-v2').position))
  await click('Сбросить позицию')
  assert.equal(await page.evaluate(()=>readStored('prefs-v2').position),null)
  await click('Закрыть')
  await click('Квоты')
  await page.evaluate(()=>window.refresh(false))
  await page.evaluate(()=>window.refresh(true,31))
  const stale=page.locator('.tm-window').first()
  assert.equal(await stale.evaluate(el=>el.classList.contains('stale')),true)
  assert.equal(await stale.locator('strong').textContent(),'69%')
  assert.match(await stale.locator('small').textContent(),/Устарело/)
  await click('Свернуть')
  await page.evaluate(()=>window.refresh(true,9,false,Date.now()+1000))
  assert.match(await pill.innerText(),/91%/)
  await click('Открыть монитор')
  await page.evaluate(()=>{
    const now=Date.now
    Date.now=()=>now()+90000
    const observed=Date.now()
    window.refresh(true,17,false,observed-15000,new Date(observed-10000).toISOString())
  })
  const expired=page.locator('.tm-window')
  assert.equal(await expired.evaluate(el=>el.classList.contains('stale')),true)
  assert.equal(await expired.locator('strong').textContent(),'83%')
  assert.match(await expired.locator('small').textContent(),/Устарело/)
  assert.match(await expired.getAttribute('title'),/Сброс ·/)
  assert.equal(await page.locator('.tm-insights .ok').count(),0)
  await click('Свернуть')
  await checkFocus()
  await page.evaluate(()=>window.refresh(true,17,false,Date.now()))
  assert.match(await pill.innerText(),/83%/)
  await page.evaluate(()=>window.hideChat())
  await page.waitForFunction(()=>metrics().timers===0)
  assert.equal(await page.locator('.t3-monitor').count(),0)
  await page.evaluate(()=>window.teardown())
  for(let i=0;i<10;i++) {
    await page.evaluate(()=>window.mount())
    await pill.waitFor()
    await page.evaluate(()=>window.teardown())
    assert.deepEqual(await page.evaluate(()=>({timers:metrics().timers,subscriptions:metrics().subscriptions})),{timers:0,subscriptions:0})
  }
  await mountHost(page,{releaseStatus:'pending',releasePayload:[{tag_name:'v'+nextVersion}]})
  await page.evaluate(()=>{window.teardown();window.mount()})
  assert.equal((await page.evaluate(()=>metrics())).fetchCalls,1)
  assert.equal(await page.evaluate(()=>window.pendingSignal?.aborted),false)
  await page.evaluate(()=>{window.teardown();window.finishFetch()})
  assert.equal(await page.evaluate(()=>window.pendingSignal?.aborted),true)
  await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)))
  assert.equal(await page.evaluate(()=>readStored('update-check-v1',null)),null)
  assert.deepEqual(await page.evaluate(()=>({timers:metrics().timers,subscriptions:metrics().subscriptions})),{timers:0,subscriptions:0})
}

export async function checkHostResilience(page) {
  await mountHost(page,{disableInternals:true,disableAgentUsage:true})
  await page.getByRole('button',{name:'Открыть монитор',exact:true}).click()
  assert.equal(await page.locator('.tm-panel').count(),1)
  assert.equal(await page.locator('.tm-list section').count(),1)
  await page.getByRole('button',{name:'Расход',exact:true}).click()
  assert.match(await page.locator('.tm-panel main').innerText(),/недоступен/)
  assert.equal(await page.evaluate(()=>metrics().history),0)
  await page.evaluate(()=>{
    document.documentElement.dataset.themeId='custom'
    document.documentElement.style.setProperty('--popover','#123456')
    document.documentElement.style.setProperty('--foreground','#f0f0f0')
    document.documentElement.classList.add('light')
  })
  await page.locator('.t3-monitor.tm-light').waitFor()
  assert.deepEqual(await page.locator('.tm-panel').evaluate(el=>{
    const style=getComputedStyle(el)
    return [style.backgroundColor,style.color]
  }),['rgb(18, 52, 86)','rgb(240, 240, 240)'])
  await page.evaluate(()=>{
    localStorage.clear()
    window.dispatchEvent(new StorageEvent('storage',{key:null,storageArea:localStorage}))
  })
  await page.getByRole('button',{name:'Settings',exact:true}).click()
  await page.evaluate(()=>{Storage.prototype.setItem=()=>{throw new DOMException('Full','QuotaExceededError')}})
  await page.getByLabel('Language').selectOption('zh')
  assert.equal(await page.locator('.tm-shell').getAttribute('lang'),'zh')
  assert.equal(await page.evaluate(()=>readStored('prefs-v2')),null)
  await page.evaluate(()=>window.teardown())
  assert.deepEqual(await page.evaluate(()=>({timers:metrics().timers,subscriptions:metrics().subscriptions})),{timers:0,subscriptions:0})
}

export async function checkUpdates(page) {
  await mountHost(page,{releaseStatus:'pending'})
  const newer=await page.evaluate(version=>{
    const checkedAt=Date.now()+1000
    const success={status:'ok',checkedAt,latest:{version,tag:'v'+version,prerelease:true,checkedAt}}
    writeStored('update-check-v1',success)
    window.failFetch()
    return success
  },nextVersion)
  await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)))
  assert.deepEqual(await page.evaluate(()=>readStored('update-check-v1')),newer)
  await page.evaluate(()=>window.teardown())
  await mountHost(page,{releasePayload:[{tag_name:'v'+nextVersion,prerelease:false,draft:false}]})
  const badge=page.getByRole('button',{name:'↑ v'+nextVersion,exact:true})
  await badge.waitFor()
  await badge.click()
  await page.locator('.tm-settings').waitFor()
  await page.getByRole('button',{name:'Скрыть',exact:true}).click()
  await page.getByRole('button',{name:'Свернуть',exact:true}).click()
  assert.equal(await badge.count(),0)
  assert.equal(await page.evaluate(()=>readStored('prefs-v2').dismissedUpdate),nextVersion)
  await page.evaluate(()=>window.teardown())
  await mountHost(page,{releasePayload:[{tag_name:'v'+nextVersion}],builtForT3Version:'0.1.18',runningT3Version:'0.1.19'})
  const t3Badge=page.getByRole('button',{name:'T3 v0.1.19',exact:true})
  await badge.waitFor()
  await t3Badge.click()
  const section=page.locator('.tm-updates')
  assert.match(await section.innerText(),new RegExp('v'+esc(currentVersion)))
  assert.match(await section.innerText(),/v0\.1\.18/)
  assert.match(await section.innerText(),/View → Restore Bundled Frontend/)
  assert.equal(await section.locator('a').getAttribute('href'),'https://github.com/cl4uneck/t3-usage-plugin/releases')
  const expected=await page.evaluate(()=>/^Win/i.test(navigator.platform)?'PowerShell':'Bash')
  assert.equal(await section.locator('button[aria-pressed="true"]').innerText(),expected)
  const base='https://raw.githubusercontent.com/cl4uneck/t3-usage-plugin/main/'
  for(const [shell,command] of [['PowerShell','irm '+base+'install.ps1 | iex'],['Bash','curl -fsSL '+base+'install.sh | bash']]) {
    await section.getByRole('button',{name:shell}).click()
    await section.getByRole('button',{name:'Скопировать команду обновления'}).click()
    await section.getByText('Скопировано',{exact:true}).waitFor()
    assert.equal(await page.evaluate(()=>window.copied),command)
  }
  await section.locator('div').filter({hasText:'v0.1.19'}).getByRole('button',{name:'Скрыть'}).click()
  await page.getByRole('button',{name:'Свернуть'}).click()
  assert.equal(await t3Badge.count(),0)
  assert.equal(await page.evaluate(()=>readStored('prefs-v2').dismissedT3Update),'0.1.19')
  await badge.waitFor()
  await page.evaluate(()=>window.teardown())
  for(const status of [429,'error']) {
    await mountHost(page,{releaseStatus:status})
    assert.equal(await page.getByText(new RegExp('↑\\s*v'+esc(nextVersion))).count(),0)
    assert.equal((await page.evaluate(()=>metrics())).fetchCalls,1)
    await page.evaluate(()=>window.teardown())
  }
}

export async function checkPartialCosts(page) {
  await mountHost(page)
  await page.evaluate(()=>{
    const day=offset=>new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(Date.now()+offset*86400000))
    window.day1=day(-1); window.day2=day(0)
    window.mockUsage={environments:[{environmentId:'test',isConnected:true,canReadDiagnostics:true,summary:{buckets:[
      {day:window.day1,provider:'codex',model:'fixture',totals:{uncachedInputTokens:1000},costUsd:693.34,unpricedRecords:1},
      {day:window.day2,provider:'codex',model:'fixture',uncachedInput:50,costUsd:null}
    ]}},{environmentId:'other',summary:{buckets:[{output:123456,costUsd:100}]}}]}})
  await page.locator('.tm-pill').click()
  await page.getByRole('button',{name:'\u0420\u0430\u0441\u0445\u043e\u0434',exact:true}).click()
  await page.getByRole('button',{name:'7 \u0434',exact:true}).click()
  assert.match(await page.locator('.tm-metrics').innerText(),/~\$693\.34/)
  assert.match(await page.locator('.tm-model').innerText(),/~\$693\.34/)
  const ticks=page.locator('.tm-yaxis span')
  assert.deepEqual(await ticks.allTextContents(),['1 \u0442\u044b\u0441.','500','0'])
  const geometry=await page.locator('.tm-chart-plot').evaluate(el=>{
    const bars=el.querySelector('.tm-bars').getBoundingClientRect()
    return [...el.querySelectorAll('.tm-yaxis span')].map(span=>{const r=span.getBoundingClientRect();return (r.top+r.bottom)/2-bars.top})
  })
  for(const [i,y] of [0,72.5,145].entries()) assert.ok(Math.abs(geometry[i]-y)<1)
  assert.ok(await page.locator('.tm-chart-plot').evaluate(el=>{
    const bars=[...el.querySelectorAll('.tm-bars div')], labels=[...el.querySelectorAll('.tm-xaxis span')]
    return labels.every((label,i)=>{const a=label.getBoundingClientRect(),b=bars[i].getBoundingClientRect();return Math.abs((a.left+a.right-b.left-b.right)/2)<1})
  }))
  assert.match(await page.locator('.tm-bars div').first().getAttribute('title'),/1,000.*\$693\.34|1\s000.*\$693\.34/)
  await page.evaluate(()=>{
    window.teardown()
    localStorage.removeItem('t3-usage-monitor:history-v1-test')
    window.mockUsage.environments[0].summary.buckets=[{day:window.day1,provider:'codex',model:'fixture',costUsd:0},{day:window.day2,provider:'codex',model:'fixture',costUsd:null}]
    window.mount()
  })
  await page.locator('.tm-pill').click()
  await page.getByRole('button',{name:'\u0420\u0430\u0441\u0445\u043e\u0434',exact:true}).click()
  await page.getByRole('button',{name:'7 \u0434',exact:true}).click()
  assert.match(await page.locator('.tm-metrics').innerText(),/~\$0\.00/)
  assert.match(await page.locator('.tm-model').innerText(),/~\$0\.00/)
  assert.match(await page.locator('.tm-bars div').first().getAttribute('title'),/\$0/)
  assert.match(await page.locator('.tm-bars div').nth(1).getAttribute('title'),/Some records are not priced|не|priced/i)
  await page.evaluate(()=>{
    window.teardown()
    localStorage.removeItem('t3-usage-monitor:history-v1-test')
    window.mockUsage.environments[0].summary.buckets=[{day:window.day2,provider:'codex',model:'fixture',costUsd:null}]
    window.mount()
  })
  await page.locator('.tm-pill').click()
  await page.getByRole('button',{name:'\u0420\u0430\u0441\u0445\u043e\u0434',exact:true}).click()
  await page.getByRole('button',{name:'7 \u0434',exact:true}).click()
  assert.match(await page.locator('.tm-metrics').innerText(),/\u2014/)
  assert.match(await page.locator('.tm-model').innerText(),/\u2014/)
  await page.evaluate(()=>window.teardown())
}

export async function checkRegression(page) {
  await mountHost(page)
  await page.locator('.tm-pill').click()
  await page.getByRole('button',{name:'Настройки',exact:true}).click()
  const card=page.locator('.tm-settings')
  const select=card.locator('select').first()
  for(const [value,label,ui] of [['en','Language','Context'],['ru','\u042f\u0437\u044b\u043a','\u041a\u043e\u043d\u0442\u0435\u043a\u0441\u0442'],['zh','\u8bed\u8a00','\u4e0a\u4e0b\u6587'],['auto','\u042f\u0437\u044b\u043a','\u041a\u043e\u043d\u0442\u0435\u043a\u0441\u0442']]) {
    await select.selectOption(value)
    assert.equal(await page.evaluate(()=>readStored('prefs-v2').lang),value)
    assert.match(await card.innerText(),new RegExp(label))
    assert.match(await page.locator('.tm-panel footer').innerText(),new RegExp(ui))
  }
  await page.getByRole('button',{name:'Свернуть',exact:true}).click()
  const pill=page.locator('.tm-pill')
  assert.ok(Math.abs((await pill.boundingBox()).y-58)<1)
  const opener=page.getByRole('button',{name:'\u041e\u0442\u043a\u0440\u044b\u0442\u044c \u043c\u043e\u043d\u0438\u0442\u043e\u0440',exact:true})
  for(const key of ['Enter','Space']) {
    await opener.focus(); await page.keyboard.press(key)
    await page.locator('.tm-panel').waitFor()
    await page.getByRole('button',{name:'\u0421\u0432\u0435\u0440\u043d\u0443\u0442\u044c',exact:true}).click()
  }
  for(const [ctx,expected] of [[{usedPercentage:42},/42%/],[null,/\u2014/],[{usedTokens:0,maxTokens:100},/0%/],[{tokensUsed:25,contextWindow:100},/25%/],[{tokensUsed:50,totalTokens:100},/50%/]]) {
    await page.evaluate(value=>window.setContext(value),ctx)
    await opener.click()
    assert.match(await page.locator('.tm-panel footer').innerText(),expected)
    await page.getByRole('button',{name:'\u0421\u0432\u0435\u0440\u043d\u0443\u0442\u044c',exact:true}).click()
  }
  await page.setViewportSize({width:360,height:1150})
  await opener.click()
  assert.ok(await page.locator('.tm-panel footer i').evaluate(el=>getComputedStyle(el).display!=='none'&&el.getBoundingClientRect().width>0))
  await page.evaluate(()=>window.teardown())
  await page.setViewportSize({width:710,height:1100})
}

export async function checkHotfix(page) {
  await mountHost(page,{releaseStatus:'pending'})
  await page.evaluate(()=>{
    const header=document.createElement('header')
    header.dataset.chatHeader=''
    header.style.cssText='position:fixed;top:0;height:52px;width:100%'
    document.body.appendChild(header)
    writeStored('prefs-v2',{...readStored('prefs-v2'),position:{x:0,y:4}})
    window.dispatchEvent(new Event('resize'))
  })
  assert.ok((await page.locator('.tm-pill').boundingBox()).y>=58)
  await page.getByRole('button',{name:'Открыть монитор',exact:true}).click()
  assert.ok((await page.locator('.tm-panel').boundingBox()).y>=58)
  assert.ok((await page.getByRole('button',{name:'Настройки',exact:true}).boundingBox()).y>=58)
  const keyboard=await page.evaluate(()=>{
    let reached=0
    window.addEventListener('keydown',()=>reached++)
    const button=document.querySelector('.tm-panel button')
    button.focus()
    const event=new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true})
    button.dispatchEvent(event)
    return {prevented:event.defaultPrevented,reached}
  })
  assert.deepEqual(keyboard,{prevented:true,reached:0})
  await page.getByRole('button',{name:'Открыть монитор',exact:true}).click()
  const outside=await page.evaluate(()=>{
    const input=document.body.appendChild(document.createElement('input'))
    input.focus()
    const event=new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true})
    input.dispatchEvent(event)
    return event.defaultPrevented
  })
  assert.equal(outside,false)
  await page.evaluate(()=>{
    const day=offset=>new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(Date.now()+offset*86400000))
    window.setProviders([{instanceId:'c',driver:'claudeAgent',displayName:'Claude fixture',enabled:true}])
    window.mockUsage={summary:{buckets:[{day:day(-1),provider:'claude',model:'hidden-model',uncachedInput:100,costUsd:1},{day:day(0),provider:'codex',model:'visible-model',uncachedInput:5,costUsd:0}]}}
    writeStored('prefs-v2',{...readStored('prefs-v2'),hiddenDrivers:['claudeAgent'],checkUpdates:false})
  })
  assert.equal(await page.evaluate(()=>window.pendingSignal.aborted),true)
  await page.getByRole('button',{name:'Расход',exact:true}).click()
  await page.getByRole('button',{name:'7 д',exact:true}).click()
  assert.equal(await page.locator('.tm-model').count(),1)
  assert.match(await page.locator('.tm-model').innerText(),/visible-model/)
  assert.equal(await page.locator('.tm-bars div').count(),1)
  await page.getByRole('button',{name:'Провайдеры',exact:true}).click()
  assert.doesNotMatch(await page.locator('.tm-tracked').innerText(),/Claude/)
  await page.evaluate(()=>writeStored('prefs-v2',{...readStored('prefs-v2'),hiddenDrivers:['claudeAgent','codex']}))
  assert.match(await page.locator('.tm-tracked').innerText(),/Все провайдеры скрыты/)
  await page.getByRole('button',{name:'Настройки',exact:true}).click()
  assert.match(await page.locator('.tm-settings').innerText(),/Claude Code/)
  await page.evaluate(()=>window.teardown())
}


export async function checkReviewFixes(page) {
  await mountHost(page,{disableInternals:true,initialStore:{'tracking-v1-test':null},releaseStatus:'pending'})
  await page.evaluate(()=>window.setProviders([]))
  assert.equal(await page.locator('.tm-pill').count(),1)
  await page.evaluate(()=>{
    document.documentElement.style.fontSize='16px'
    document.documentElement.style.setProperty('--workspace-topbar-height','3.25rem')
    window.dispatchEvent(new Event('resize'))
  })
  assert.ok((await page.locator('.tm-pill').boundingBox()).y>=58)
  await page.evaluate(()=>{const el=document.createElement('header');el.dataset.chatHeader='';el.style.cssText='position:fixed;top:0;height:52px;width:100%';document.body.appendChild(el)})
  await page.waitForFunction(()=>{const header=document.querySelector('[data-chat-header]');const pill=document.querySelector('.tm-pill');const h=header.getBoundingClientRect();const p=pill.getBoundingClientRect();return header.contains(pill)&&p.top>=h.top&&p.bottom<=h.bottom})
  await page.getByRole('button',{name:'\u041e\u0442\u043a\u0440\u044b\u0442\u044c \u043c\u043e\u043d\u0438\u0442\u043e\u0440',exact:true}).click()
  await page.waitForFunction(()=>{const header=document.querySelector('[data-chat-header]');return document.querySelector('.tm-panel').getBoundingClientRect().top>=Math.ceil(header.getBoundingClientRect().bottom)+6})
  await page.evaluate(()=>document.querySelector('[data-chat-header]').style.height='90px')
  await page.waitForFunction(()=>{const header=document.querySelector('[data-chat-header]');return document.querySelector('.tm-panel').getBoundingClientRect().top>=Math.ceil(header.getBoundingClientRect().bottom)+6})
  await page.evaluate(()=>{const header=document.querySelector('[data-chat-header]');header.style.boxSizing='content-box';header.style.paddingBlock='20px'})
  await page.waitForFunction(()=>{const header=document.querySelector('[data-chat-header]');return document.querySelector('.tm-panel').getBoundingClientRect().top>=Math.ceil(header.getBoundingClientRect().bottom)+6})
  assert.equal(await page.evaluate(()=>getComputedStyle(document.querySelector('[data-chat-header]')).height),'90px')
  await page.getByRole('button',{name:'\u0421\u0432\u0435\u0440\u043d\u0443\u0442\u044c',exact:true}).click()
  await page.evaluate(()=>{
    window.setProviders([{instanceId:'c',driver:'claudeAgent',enabled:true}])
    writeStored('prefs-v2',{...readStored('prefs-v2'),hiddenDrivers:['claude'],checkUpdates:false})
  })
  await page.getByRole('button',{name:'\u041e\u0442\u043a\u0440\u044b\u0442\u044c \u043c\u043e\u043d\u0438\u0442\u043e\u0440',exact:true}).click()
  await page.getByRole('button',{name:'\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438',exact:true}).click()
  const checkbox=page.locator('.tm-settings label').filter({hasText:'Claude Code'}).locator('input')
  assert.equal(await checkbox.count(),1)
  assert.equal(await checkbox.isChecked(),false)
  await checkbox.check()
  assert.deepEqual(await page.evaluate(()=>readStored('prefs-v2').hiddenDrivers),[])
  await page.evaluate(()=>window.teardown())

  await mountHost(page,{releaseStatus:'pending',fastTimeout:true})
  await page.waitForFunction(()=>readStored('update-check-v1',null)?.status==='error')
  const timed=await page.evaluate(()=>({cache:readStored('update-check-v1'),calls:metrics().fetchCalls}))
  assert.ok(Number.isFinite(timed.cache.checkedAt))
  assert.equal(timed.cache.latest,null)
  await page.evaluate(()=>window.setContext({usedPercentage:12}))
  assert.equal((await page.evaluate(()=>metrics().fetchCalls)),timed.calls)
  await page.evaluate(()=>window.teardown())

  await mountHost(page,{releaseStatus:'pending',initialStore:{'update-check-v1':{status:'ok',checkedAt:Date.now()+86400000,latest:{version:'9.9.9'}}}})
  assert.doesNotMatch(await page.locator('body').innerText(),/9\.9\.9/)
  await page.evaluate(()=>window.teardown())
}
