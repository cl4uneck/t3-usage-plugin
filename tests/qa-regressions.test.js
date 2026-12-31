import test from 'node:test'
import assert from 'node:assert/strict'
import {buildSync} from 'esbuild'
import {chromium} from 'playwright-core'

const bundle=buildSync({stdin:{resolveDir:process.cwd(),loader:'jsx',contents:`
import React from 'react';import {createRoot} from 'react-dom/client';
import {UsageMonitorOverlay} from './src/overlay.jsx';
import {Monitor} from './src/Monitor.jsx';
import {createHistoryStore,mergeHistoryBuckets,historyStorageKey} from './src/historyStore.js';
import {setStored} from './src/storage.js';
localStorage.setItem('t3-usage-monitor:prefs-v2',JSON.stringify({lang:'en',checkUpdates:false}));
const root=createRoot(document.querySelector('#root'));
window.lineageFixture=()=>root.render(<UsageMonitorOverlay environmentId="lineage-qa" lineageAgents={[
  {id:'parent',title:'Planner',driver:'codex',model:'model-parent',status:'running',durationMs:45000},
  {id:'child',parentId:'parent',title:'Worker',driver:'codex',model:'model-child',status:'completed',durationMs:420000}
]}/>);
window.invalidJournal=()=>root.render(<Monitor initialOpen data={{tracked:[]}} now={Date.now()}
  historyStore={{environmentId:'qa',entries:[{provider:'codex',environmentId:'wrong',day:'2025-01-01'}]}}/>);
window.seedHistory=()=>{
  const store=createHistoryStore({environmentId:'qa',retentionDays:null})
  const buckets=[0,60,180,460,800].map(age=>({day:new Date(Date.now()-age*86400000).toISOString().slice(0,10),
    provider:'codex',model:'sample',uncachedInput:1000+age,costUsd:1}))
  setStored(historyStorageKey('qa'),mergeHistoryBuckets(store,buckets))
};
const providers=['codex','pi','opencode','cursor'].map(driver=>({driver,instanceId:driver,usageLimits:{checkedAt:new Date().toISOString(),windows:[{id:'5h',usedPercent:20},{id:'7d',usedPercent:30}]}}));
root.render(<UsageMonitorOverlay environmentId="qa" providers={providers}/>);window.unmount=()=>root.unmount();
`},bundle:true,write:false,define:{'process.env.NODE_ENV':'"production"'}}).outputFiles[0].text

async function fixture(t,sibling=false) {
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined,headless:true})
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:1100,height:780}})
  page.setDefaultTimeout(5000)
  await page.route('https://qa.test/',route=>route.fulfill({contentType:'text/html',body:`<!doctype html><html><head><style>
  html {color-scheme:light;--popover:#fff;--card:#ffffff;--foreground:#18181b;--muted-foreground:#71717b;--border:#e4e4e7}
  html.dark {color-scheme:dark;--popover:#18181b;--card:#242428;--foreground:#fafafa;--muted-foreground:#b0b0b8;--border:#3f3f46}
  body {margin:0;--workspace-topbar-height:40px} header {display:flex;width:${sibling?'854':'970'}px;height:40px;align-items:center}
  #title {flex:1;min-width:0} #max {width:28px;height:40px;${sibling===true?'flex:none':sibling==='overlap'?'':'position:fixed;left:826px;top:0'}}
  [data-workspace-titlebar-controls] {position:fixed;left:858px;top:0;width:112px;height:40px}
  </style></head><body><header data-chat-header><div id="title">Title</div><div data-usage-monitor-slot></div>${sibling===true?'<button id="max">Max</button>':sibling==='child'?'<div data-workspace-titlebar-controls><button id="max" style="position:relative;left:-32px" aria-label="Maximize panel">Max</button></div>':''}</header>
  ${sibling==='overlap'?'<div style="position:absolute;left:826px;top:0"><button id="max">Max</button></div>':sibling?'':'<button id="max">Max</button>'}<div data-workspace-titlebar-controls></div><textarea aria-label="Chat"></textarea><div id="root"></div></body></html>`}))
  await page.goto('https://qa.test/')
  await page.addStyleTag({path:'src/styles.css'})
  await page.evaluate(()=>{
    const native=window.matchMedia.bind(window), media=native('(prefers-color-scheme: light)'), listeners=new Set()
    const add=media.addEventListener.bind(media),remove=media.removeEventListener.bind(media)
    media.addEventListener=(type,fn,...rest)=>{if(type==='change')listeners.add(fn);return add(type,fn,...rest)}
    media.removeEventListener=(type,fn,...rest)=>{if(type==='change')listeners.delete(fn);return remove(type,fn,...rest)}
    const Native=window.ResizeObserver;window.observedTargets=new Set();window.ResizeObserver=class extends Native {observe(target,...args){window.observedTargets.add(target);return super.observe(target,...args)}}
    window.matchMedia=query=>query==='(prefers-color-scheme: light)'?media:native(query)
    window.themeListenerCount=()=>listeners.size
  })
  await page.addScriptTag({content:bundle})
  await page.locator('.tm-docked .tm-pill').waitFor()
  return page
}
const button=(page,name)=>page.getByRole('button',{name,exact:true})

test('QA-01: floating and flex header buttons do not overlap the dock',async t=>{
  for(const sibling of [false,true,'overlap','child']) {
    const page=await fixture(t,sibling)
    await page.evaluate(()=>{const left=document.createElement('button');left.id='left-control';left.style.cssText='position:fixed;left:16px;top:8px;width:32px;height:24px';document.body.append(left)})
    await page.waitForTimeout(100)
    const dock=await page.locator('.tm-docked').boundingBox(), max=await page.locator('#max').boundingBox()
    assert.ok(dock.width>100,JSON.stringify({dock,max}))
    if(sibling==='child') {
      assert.equal(max.x,826)
      assert.ok(dock.x+dock.width<=818,JSON.stringify({dock,max}))
      await page.locator('#max').evaluate(el=>el.addEventListener('click',()=>window.maxClicked=true))
      await page.mouse.click(840,20)
      assert.equal(await page.evaluate(()=>window.maxClicked),true)
    }
    assert.ok(dock.x+dock.width<=max.x || max.x+max.width<=dock.x,JSON.stringify({dock,max}))
    assert.equal(await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.id,{x:max.x+max.width/2,y:20}),'max')
    await page.close()
  }
})

test('QA-02: theme follows the host and light text has contrast',async t=>{
  const page=await fixture(t)
  const check=async selector=>{
    const result=await page.locator(selector).first().evaluate(el=>{
      const parse=c=>c.match(/[\d.]+/g).slice(0,3).map(Number).map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4})
      const lum=c=>{const [r,g,b]=parse(c);return .2126*r+.7152*g+.0722*b}
      let bg=el;while(bg&&getComputedStyle(bg).backgroundColor==='rgba(0, 0, 0, 0)')bg=bg.parentElement
      const a=lum(getComputedStyle(el).color),b=lum(getComputedStyle(bg).backgroundColor)
      return (Math.max(a,b)+.05)/(Math.min(a,b)+.05)
    })
    assert.ok(result>=4.5,selector+' '+result)
  }
  assert.equal(await page.locator('.tm-docked').evaluate(el=>[el.classList.contains('tm-light'),getComputedStyle(el).colorScheme].join(':')),'true:light')
  await check('.tm-docked .tm-chip strong')
  await page.locator('.tm-docked .tm-chip').first().click()
  assert.equal(await page.locator('.tm-overlay').evaluate(el=>[el.classList.contains('tm-light'),getComputedStyle(el).colorScheme].join(':')),'true:light')
  await check('.tm-segment button[aria-pressed=true]')
  await check('.tm-window strong')
  await page.locator('[data-tab=history]').click()
  await page.mouse.move(1000,700)
  await check('.tm-panel nav button[aria-pressed=true]')
  await button(page,'Settings').click()
  await page.mouse.move(1000,700)
  await check('.tm-settings .tm-segment button[aria-pressed=true]')
  for(const theme of ['dark','light','dark']) {
    await page.evaluate(value=>{document.documentElement.className=value},theme)
    await page.waitForFunction(value=>document.querySelector('.tm-overlay').classList.contains('tm-'+value),theme)
  }
  await button(page,'Close').click()
  for(const theme of ['light','dark']) {
    await page.evaluate(value=>{document.documentElement.className=value},theme)
    await page.waitForFunction(value=>document.querySelector('.tm-overlay').classList.contains('tm-'+value),theme)
    for(const tab of ['accounts','agents','report']) {
      await page.locator('[data-tab='+tab+']').click()
      await page.mouse.move(1000,700)
      await check('.tm-panel nav button[aria-pressed=true]')
    }
  }
  assert.equal(await page.evaluate(()=>themeListenerCount()),1)
  await page.evaluate(()=>unmount())
  assert.equal(await page.evaluate(()=>themeListenerCount()),0)
})

async function checkContrast(page,label) {
  const failures=await page.locator('.tm-overlay').evaluate(root=>{
    const rgba=value=>{
      const match=value.match(/[\d.]+/g)
      if(!match)return [0,0,0,0]
      const nums=match.map(Number)
      return value.startsWith('color(srgb')?[nums[0]*255,nums[1]*255,nums[2]*255,nums[3]??1]:nums
    }
    const blend=(fg,bg)=>fg.slice(0,3).map((v,i)=>v*(fg[3]??1)+bg[i]*(1-(fg[3]??1)))
    const lum=color=>color.slice(0,3).map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4}).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0)
    const lowRatio=(fgCss,bgCss)=>{const bg=blend(rgba(bgCss),[255,255,255]),fg=blend(rgba(fgCss),bg),a=lum(fg),b=lum(bg);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05)}
    if(lowRatio('color(srgb 0.443 0.443 0.482)','rgb(238, 240, 245)')>=4.5)throw new Error('srgb contrast normalization broken')
    return [...root.querySelectorAll('*')].filter(el=>
      (el.matches('select,input[type=text],input[type=number],input[type=time]') ||
       [...el.childNodes].some(n=>n.nodeType===3&&n.textContent.trim())) &&
      el.checkVisibility({visibilityProperty:true,opacityProperty:true})&&!el.closest(':disabled,[aria-disabled=true]')).flatMap(el=>{
      let bg=[255,255,255],chain=[]
      for(let node=el;node;node=node.parentElement)chain.push(rgba(getComputedStyle(node).backgroundColor))
      for(const color of chain.reverse())bg=blend(color,bg)
      const color=getComputedStyle(el,el.matches(':placeholder-shown')?'::placeholder':null).color
      const fg=blend(rgba(color),bg),a=lum(fg),b=lum(bg),ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05)
      return ratio<4.5?[{text:el.textContent.trim().slice(0,80),ratio,color,bg}]:[]
    })
  })
  assert.deepEqual(failures,[],label+' '+JSON.stringify(failures))
}

test('QA-02: visible text meets contrast on all screens in both themes',async t=>{
  const page=await fixture(t)
  await page.locator('.tm-docked .tm-chip').first().click()
  for(const theme of ['light','dark']) {
    await page.evaluate(value=>{document.documentElement.className=value},theme)
    await page.waitForFunction(value=>document.querySelector('.tm-overlay').classList.contains('tm-'+value),theme)
    for(const tab of ['overview','accounts','history','agents','report']) {
      await page.locator('[data-tab='+tab+']').click()
      await page.mouse.move(1000,700)
      await checkContrast(page,theme+' '+tab)
    }
    await button(page,'Settings').click()
    await checkContrast(page,theme+' settings')
    await button(page,'Close').click()
  }
})

test('Settings remains usable with a mismatched historyStore prop',async t=>{
  const page=await fixture(t)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.evaluate(()=>invalidJournal())
  await button(page,'Settings').click()
  await page.getByLabel('History retention').waitFor()
  assert.equal(await page.locator('.tm-history-storage').count(),0)
  await button(page,'Close').click()
  await button(page,'Settings').waitFor()
  assert.deepEqual(errors,[])
})

test('expanded alerts, WIN-03, Forever and long history ranges fit and meet AA in both themes',async t=>{
  const page=await fixture(t)
  await page.addStyleTag({content:'header[data-chat-header]{width:100%} #max,[data-workspace-titlebar-controls]{display:none}'})
  const check=async label=>{
    await page.mouse.move(1,1)
    await checkContrast(page,label)
    const overflow=await page.locator('.tm-panel').evaluate(panel=>{
      const {left,right}=panel.getBoundingClientRect()
      return {page:document.documentElement.scrollWidth-innerWidth,panel:panel.scrollWidth-panel.clientWidth,
        outside:left<0||right>innerWidth}
    })
    assert.deepEqual(overflow,{page:0,panel:0,outside:false},label+' '+JSON.stringify(overflow))
  }
  for(const width of [710,360])for(const theme of ['light','dark']){
    const label=theme+' '+width
    await page.setViewportSize({width,height:780})
    await page.evaluate(value=>{document.documentElement.className=value},theme)
    await page.locator('.tm-overlay.tm-'+theme).waitFor({state:'attached'})
    await page.locator('textarea').focus()
    await page.locator('.tm-pill .tm-chip').first().click()
    await button(page,'Settings').click()
    await page.locator('summary').filter({hasText:'Alerts'}).click()
    await page.getByLabel('Enable alerts').check()
    await page.getByLabel('Quiet hours').check()
    await page.locator('summary').filter({hasText:'WIN-03'}).click()
    await page.getByLabel(/Use Companion Window/).check()
    const url=page.getByLabel('Loopback pop-out URL')
    await url.fill('http://localhost:47821/popout')
    const retention=page.getByLabel('History retention')
    await retention.selectOption('forever')
    assert.equal(await retention.inputValue(),'forever')
    await page.locator('.tm-history-storage').waitFor()
    await check(label+' settings')
    await page.evaluate(()=>{
      const key='t3-usage-monitor:prefs-v2',prefs=JSON.parse(localStorage.getItem(key))
      const newValue=JSON.stringify({...prefs,companion:{popoutMode:'disabled',popoutUrl:''}})
      localStorage.setItem(key,newValue)
      window.dispatchEvent(new StorageEvent('storage',{key,newValue,storageArea:localStorage}))
    })
    await page.waitForFunction(()=>document.querySelector('.tm-integration input[type=text]').value==='')
    await url.focus()
    await page.keyboard.press('Escape')
    assert.ok(await button(page,'Settings').evaluate(el=>el===document.activeElement))
    await page.evaluate(()=>seedHistory())
    await page.locator('[data-tab=history]').click()
    for(const range of ['1y','All']){
      const selected=button(page,range)
      await selected.click()
      assert.equal(await selected.getAttribute('aria-pressed'),'true')
      await page.locator('.tm-chart').waitFor()
      assert.equal(await page.locator('.tm-bars>div').count(),range==='1y'?3:5)
      await check(label+' '+range)
    }
    await page.keyboard.press('Escape')
    assert.equal(await page.evaluate(()=>document.activeElement.tagName),'TEXTAREA')
  }
})

test('QA-03: reset retains focus and Escape returns to the editor',async t=>{
  const page=await fixture(t)
  await page.locator('textarea').focus()
  await page.locator('.tm-docked .tm-chip').first().click()
  await button(page,'Settings').click()
  await button(page,'Drag mode').click()
  const drag=await page.locator('.tm-drag-bar').boundingBox()
  await page.mouse.move(drag.x+10,drag.y+10);await page.mouse.down();await page.mouse.move(drag.x+50,drag.y+30);await page.mouse.up()
  await button(page,'Done').click()
  await button(page,'Reset position').click()
  assert.ok(await page.evaluate(()=>!!document.activeElement.closest('.tm-panel')))
  await page.keyboard.press('Escape');await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(()=>document.activeElement.tagName),'TEXTAREA')
})

test('Escape on the host body does not close the monitor',async t=>{
  const page=await fixture(t)
  await page.locator('.tm-docked .tm-chip').first().click()
  const prevented=await page.evaluate(()=>{
    const dialog=document.createElement('div');dialog.setAttribute('role','dialog');document.body.append(dialog)
    document.activeElement.blur()
    const event=new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true})
    document.body.dispatchEvent(event)
    return event.defaultPrevented
  })
  assert.equal(prevented,false)
  assert.equal(await page.locator('.tm-panel').isVisible(),true)
})

test('message buttons do not create resize observations',async t=>{
  const page=await fixture(t)
  const count=await page.evaluate(async()=>{
    window.observedTargets.clear()
    const messages=document.createElement('div');messages.dataset.chatMessages=''
    messages.innerHTML='<button>message</button>'.repeat(500);document.body.append(messages)
    window.dispatchEvent(new Event('resize'))
    await new Promise(resolve=>setTimeout(resolve,100))
    return window.observedTargets.size
  })
  assert.ok(count<15,String(count))
})

test('Settings keeps Alerts separate from color thresholds and WIN-03 accepts only a clean loopback pop-out URL',async()=>{
  const {readFileSync}=await import('node:fs')
  const {normalizeCompanion,normalizeCompanionPopoutUrl}=await import('../src/storage.js')
  const source=readFileSync(new URL('../src/Settings.jsx',import.meta.url),'utf8')
  assert.match(source,/function AlertSettings/)
  assert.match(source,/<AlertSettings \{\.\.\.\{t,prefs,setPrefs\}\}\/>/)
  const alerts=source.slice(source.indexOf('function AlertSettings'),source.indexOf('function CompanionSettings'))
  assert.ok(!/colorThresholds|warnThreshold|dangerThreshold/.test(alerts))
  assert.match(source,/t\.colorThresholds/)
  for(const bad of ['http://example.com:47821/popout','http://192.168.1.2:47821/popout','http://[::1]:47821/popout',
    'http://127.0.0.1:47821/popout?token=secret','http://127.0.0.1:47821/popout#token=x','http://user:pw@127.0.0.1:47821/popout',
    'http://127.0.0.1:0/popout','http://127.0.0.1:70000/popout','https://127.0.0.1:47821/popout','http://127.0.0.1.evil.test:1/popout'])
    assert.equal(normalizeCompanionPopoutUrl(bad),'',bad)
  const good='http://localhost:47821/popout'
  assert.deepEqual(normalizeCompanion({popoutMode:'win03',popoutUrl:good}),{popoutMode:'win03',popoutUrl:good})
  assert.deepEqual(normalizeCompanion({popoutMode:'other',popoutUrl:'http://127.0.0.1:1/popout?token=x'}),{popoutMode:'disabled',popoutUrl:''})
})


test('stale compact bar shows the saved weekly quota until its reset',async t=>{
  const page=await fixture(t)
  const staleBundle=buildSync({stdin:{resolveDir:process.cwd(),loader:'jsx',contents:`
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {UsageMonitorOverlay} from './src/overlay.jsx';
    createRoot(document.querySelector('#root')).render(<UsageMonitorOverlay environmentId="stale-qa"/>);
  `},bundle:true,write:false,define:{'process.env.NODE_ENV':'"production"'}}).outputFiles[0].text
  await page.evaluate(()=>unmount())
  const seed=async expired=>page.evaluate(expired=>{
    const now=Date.now(),checked=now-9*60*60*1000
    localStorage.setItem('t3-usage-monitor:tracking-v2-stale-qa',JSON.stringify({schema:2,environmentId:'stale-qa',snapshots:[{
      id:'one',driver:'codex',environmentId:'stale-qa',checked,expires:now+86400000,status:'enabled',
      groups:[{name:'Codex',windows:[{key:'5h',label:'5h',used:20,reset:now+3600000},
        {key:'7d',label:'7d',used:35,reset:expired?now-1000:now+86400000}]}]
    }]}))
  },expired)
  await seed(false)
  await page.addScriptTag({content:staleBundle})
  const chip=page.locator('.tm-docked .tm-chip').first()
  await chip.getByText('?5h',{exact:true}).waitFor()
  assert.match(await chip.innerText(),/7d 65%/)
  assert.doesNotMatch(await chip.innerText(),/Stale 9h ago/)
  assert.match(await chip.getAttribute('aria-label'),/Stale \u00b7 9h ago/)
  assert.match(await chip.getAttribute('aria-label'),/7d/)
  await seed(true)
  await page.reload()
  await page.addStyleTag({path:'src/styles.css'})
  await page.addScriptTag({content:staleBundle})
  await page.locator('.tm-docked .tm-chip .tm-stale-badge').waitFor()
  assert.match(await page.locator('.tm-docked .tm-chip').first().innerText(),/Stale 9h ago/)
})


test('lineage agents render nested status, models and durations with contrast',async t=>{
  const page=await fixture(t)
  await page.evaluate(()=>window.lineageFixture())
  await page.locator('.tm-docked .tm-chip').first().click()
  await page.locator('[data-tab=agents]').click()
  const tree=page.locator('.tm-lineage-tree').first()
  assert.equal(await tree.locator('.tm-lineage-title').count(),2)
  assert.match(await tree.innerText(),/Planner[\s\S]*Running[\s\S]*model-parent[\s\S]*Worker[\s\S]*Done[\s\S]*model-child/)
  assert.equal(await tree.locator('li li .tm-lineage-title').innerText(),'Worker')
  assert.match(await tree.innerText(),/45s/); assert.match(await tree.innerText(),/7m/)
  await page.evaluate(()=>{
    const key='t3-usage-monitor:prefs-v2',prefs=JSON.parse(localStorage.getItem(key))
    const newValue=JSON.stringify({...prefs,lang:'ru'})
    localStorage.setItem(key,newValue)
    window.dispatchEvent(new StorageEvent('storage',{key,newValue,storageArea:localStorage}))
  })
  await page.waitForFunction(()=>document.querySelector('.tm-lineage-tree')?.innerText.includes('Работает'))
  const report=await page.locator('.tm-lineage-summary').locator('..').innerText()
  assert.doesNotMatch(report,/\?\?\?/)
  assert.match(report,/Субагенты в текущем чате · 2/)
  assert.match(report,/×1/)
  assert.match(report,/Работает · model-parent/)
  for(const theme of ['light','dark']) {
    await page.evaluate(value=>{document.documentElement.className=value},theme)
    await page.waitForFunction(value=>document.querySelector('.tm-overlay').classList.contains('tm-'+value),theme)
    await checkContrast(page,'lineage '+theme)
  }
})
