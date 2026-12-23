import assert from 'node:assert/strict'
import {buildSync} from 'esbuild'

export async function mountHost(page, options={}) {
  await page.goto('about:blank')
  await page.addScriptTag({content:buildSync({stdin:{contents:"import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';window.ctrl={React,createRoot,flushSync}",resolveDir:process.cwd()},bundle:true,write:false}).outputFiles[0].text})
  await page.evaluate(options=>{
    const {React,createRoot,flushSync}=window.ctrl
    const container=document.body.appendChild(document.createElement('div'))
    let root,Component,providers=[],writes=0,reads=0,history=0,subscriptions=0,openSettingsCalls=0,fetchCalls=0
    let releaseStatus=options.releaseStatus??200,releasePayload=options.releasePayload??[]
    let registeredSettings,openSettingsCardOpened=false
    const disposers=[]
    window.disposeHost=()=>{for(const dispose of disposers.splice(0)) dispose()}
    const intervals=new Set(),store=new Map(),listeners=new Map()
    const start=window.setInterval.bind(window),stop=window.clearInterval.bind(window)
    window.setInterval=(fn,ms,...args)=>{const id=start(fn,ms,...args);intervals.add(id);return id}
    window.clearInterval=id=>{intervals.delete(id);stop(id)}
    window.currentLang='ru'
    window.disableInternals=!!options.disableInternals
    window.disableAgentUsage=!!options.disableAgentUsage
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
    window.metrics=()=>({writes,reads,history,subscriptions,timers:intervals.size,openSettingsCalls,fetchCalls,
      settingsRegistered:!!registeredSettings,openSettingsCardOpened,disposers:disposers.length})
    const subscribe=(key,callback)=>{
      if(!listeners.has(key)) listeners.set(key,new Set())
      listeners.get(key).add(callback)
      return ()=>listeners.get(key)?.delete(callback)
    }
    const storage={
      use:(key,fallback)=>React.useSyncExternalStore(callback=>subscribe(key,callback),()=>store.has(key)?store.get(key):fallback),
      set:(key,value)=>{writes++;store.set(key,structuredClone(value));for(const fn of listeners.get(key)??[]) fn()},
      get:(key,fallback)=>store.has(key)?store.get(key):fallback,
      subscribe
    }
    const agent={useUsage:()=>{
      history++
      if(window.failUsage) throw new Error('synthetic history fault')
      React.useEffect(()=>{subscriptions++;return ()=>{subscriptions--}},[])
      return {status:'unavailable'}
    }}
    const t3={atoms:{environments:{providersByEnvironmentAtom:{}}},useAtom:()=>{reads++;return new Map([['test',providers]])}}
    window.host={React,manifest:{id:'t3-usage-monitor',version:'0.2.0',apiVersion:8},storage,
      settings:Component=>{registeredSettings=Component},
      onDispose:fn=>{disposers.push(fn)},
      openSettings:()=>{openSettingsCalls++;openSettingsCardOpened=!!registeredSettings},lang:()=>window.currentLang,
      get agent(){return window.disableAgentUsage?undefined:agent},
      get t3(){return window.disableInternals?undefined:t3},
      register:(slot,value)=>{
        if(slot!=='chat.overlay') throw Error(slot)
        Component=value
        window.mount=()=>{root=createRoot(container);render()}
        window.refresh=(enabled,usedPercent=31,stale=usedPercent===31,checkedAt=Date.now()-(stale?60000:30000),resetsAt)=>{
          providers=[{instanceId:'A',driver:'codex',displayName:'Fixture',enabled,
            usageLimits:enabled?{checkedAt:new Date(checkedAt).toISOString(),windows:[{id:'5h',kind:'session',usedPercent,resetsAt}]}:null}]
          render()
        }
        window.burst=()=>{
          const before=metrics(),times=[]
          for(let i=0;i<500;i++) {const t=performance.now();render(i);times.push(performance.now()-t)}
          return {before,after:metrics(),p95:times.sort((a,b)=>a-b)[474]}
        }
        window.hideChat=()=>render(0,true)
        window.teardown=()=>{flushSync(()=>root.unmount());root=null}
        root=createRoot(container)
        window.refresh(true,31,false)
      }}
    function render(i=0,embedded=false) {
      flushSync(()=>root.render(React.createElement(Component,{
        environmentId:'test',providerInstanceId:'A',providers,model:'fixture-model',embedded,
        working:i%2===0,runStatus:String(i),context:{usedPercentage:21}
      })))
    }
  },options)
  await page.addStyleTag({path:'build/extension/dist/styles.css'})
  await page.addScriptTag({path:'build/extension/dist/web.js'})
  await page.locator('.tm-pill').waitFor()
  await page.waitForFunction(()=>metrics().fetchCalls>0)
  if(options.releaseStatus!=='pending') await page.waitForFunction(()=>host.storage.get('update-check-v1',null)!==null)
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
  assert.equal((await page.evaluate(()=>metrics())).settingsRegistered,true)
  await page.evaluate(()=>host.storage.set('update-check-v1',{status:'ok',checkedAt:Date.now(),
    latest:{version:'0.3.0',tag:'v0.3.0',prerelease:true,checkedAt:Date.now()}}))
  await pill.locator('.tm-update-btn').click()
  const opened=await page.evaluate(()=>metrics())
  assert.equal(opened.openSettingsCalls,1)
  assert.equal(opened.openSettingsCardOpened,true)
  await click('Скрыть')
  await click('Открыть монитор')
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
    if(i===0) await checkBurst(page,'history')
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
  await checkFocus()
  await click('Открыть монитор')
  await click('Настройки')
  for(const [label,size] of [['S','sm'],['M','md'],['L','lg']]) {
    await click(label)
    assert.equal(await page.locator('.t3-monitor').evaluate((el,size)=>el.classList.contains('tm-size-'+size),size),true)
  }
  await page.getByLabel('Прозрачность').fill('75')
  assert.equal(await page.evaluate(()=>host.storage.get('prefs-v2').opacity),75)
  const provider=page.getByRole('group',{name:'Видимые провайдеры'}).getByRole('checkbox').first()
  await provider.uncheck()
  assert.deepEqual(await page.evaluate(()=>host.storage.get('prefs-v2').hiddenDrivers),['codex'])
  await click('Свернуть')
  assert.doesNotMatch(await pill.innerText(),/Fixture|Codex|69%/i)
  await click('Открыть монитор')
  await click('Настройки')
  await provider.check()
  await page.locator('.tm-settings select').selectOption('120000')
  assert.equal(await page.evaluate(()=>host.storage.get('prefs-v2').pollIntervalMs),120000)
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
  assert.ok(await page.evaluate(()=>host.storage.get('prefs-v2').position))
  await click('Сбросить позицию')
  assert.equal(await page.evaluate(()=>host.storage.get('prefs-v2').position),null)
  await click('Закрыть')
  await click('Квоты')
  await page.evaluate(()=>window.refresh(false))
  await page.evaluate(()=>window.refresh(true,31))
  assert.equal(await page.locator('.tm-window strong').first().textContent(),'—')
  await click('Свернуть')
  await page.evaluate(()=>window.refresh(true,9))
  assert.match(await pill.innerText(),/91%/)
  await click('Открыть монитор')
  await page.evaluate(()=>{
    const now=Date.now
    Date.now=()=>now()+90000
    const observed=Date.now()
    window.refresh(true,17,false,observed-15000,new Date(observed-10000).toISOString())
  })
  const expired=page.locator('.tm-window')
  assert.equal(await expired.locator('strong').textContent(),'—')
  assert.equal(await expired.locator('small').textContent(),'Обновить')
  assert.match(await expired.getAttribute('title'),/\(—\)$/)
  assert.equal(await page.locator('.tm-insights .ok strong').textContent(),'Нет рекомендации')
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
  await mountHost(page,{releaseStatus:'pending',releasePayload:[{tag_name:'v0.3.0'}]})
  assert.ok((await page.evaluate(()=>metrics())).disposers>0)
  await page.evaluate(()=>{window.teardown();window.mount()})
  assert.equal((await page.evaluate(()=>metrics())).fetchCalls,1)
  assert.equal(await page.evaluate(()=>window.pendingSignal?.aborted),false)
  await page.evaluate(()=>{window.teardown();window.disposeHost();window.finishFetch()})
  assert.equal(await page.evaluate(()=>window.pendingSignal?.aborted),true)
  await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)))
  assert.equal(await page.evaluate(()=>host.storage.get('update-check-v1',null)),null)
  assert.deepEqual(await page.evaluate(()=>({timers:metrics().timers,subscriptions:metrics().subscriptions})),{timers:0,subscriptions:0})
}

export async function checkHostResilience(page) {
  await mountHost(page,{disableInternals:true,disableAgentUsage:true})
  await page.getByRole('button',{name:'Открыть монитор',exact:true}).click()
  assert.equal(await page.locator('.tm-panel').count(),1)
  assert.equal(await page.locator('.tm-list section').count(),1)
  await page.getByRole('button',{name:'Расход',exact:true}).click()
  await page.evaluate(()=>window.teardown())
  assert.deepEqual(await page.evaluate(()=>({timers:metrics().timers,subscriptions:metrics().subscriptions})),{timers:0,subscriptions:0})
}

export async function checkUpdates(page) {
  await mountHost(page,{releaseStatus:'pending'})
  const newer=await page.evaluate(()=>{
    const checkedAt=Date.now()+1000
    const success={status:'ok',checkedAt,latest:{version:'0.3.0',tag:'v0.3.0',prerelease:true,checkedAt}}
    host.storage.set('update-check-v1',success)
    window.failFetch()
    return success
  })
  await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)))
  assert.deepEqual(await page.evaluate(()=>host.storage.get('update-check-v1')),newer)
  await page.evaluate(()=>window.teardown())
  await mountHost(page,{releasePayload:[{tag_name:'v0.3.0',prerelease:true,draft:false}]})
  const badge=page.getByRole('button',{name:/↑\s*v0\.3\.0/})
  await badge.waitFor()
  await badge.click()
  assert.equal((await page.evaluate(()=>metrics())).openSettingsCalls,1)
  await page.getByRole('button',{name:'Скрыть',exact:true}).click()
  assert.equal(await badge.count(),0)
  assert.equal(await page.evaluate(()=>host.storage.get('prefs-v2').dismissedUpdate),'0.3.0')
  await page.evaluate(()=>window.teardown())
  for(const status of [429,'error']) {
    await mountHost(page,{releaseStatus:status})
    assert.equal(await page.getByText(/↑\s*v0\.3\.0/).count(),0)
    assert.equal((await page.evaluate(()=>metrics())).fetchCalls,1)
    await page.evaluate(()=>window.teardown())
  }
}
