import test from 'node:test'
import assert from 'node:assert/strict'
import {buildSync} from 'esbuild'
import {chromium} from 'playwright-core'

const bundle=buildSync({stdin:{resolveDir:process.cwd(),loader:'jsx',contents:`
import React from 'react';import {createRoot} from 'react-dom/client';
import {UsageMonitorOverlay} from './src/overlay.jsx';
localStorage.setItem('t3-usage-monitor:prefs-v2',JSON.stringify({lang:'en',checkUpdates:false}));
const root=createRoot(document.querySelector('#root'));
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

test('QA-02: visible text meets contrast on all screens in both themes',async t=>{
  const page=await fixture(t)
  await page.locator('.tm-docked .tm-chip').first().click()
  const check=async label=>{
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
      return [...root.querySelectorAll('*')].filter(el=>[...el.childNodes].some(n=>n.nodeType===3&&n.textContent.trim())&&el.checkVisibility({visibilityProperty:true,opacityProperty:true})&&!el.closest(':disabled,[aria-disabled=true]')).flatMap(el=>{
        let bg=[255,255,255],chain=[]
        for(let node=el;node;node=node.parentElement)chain.push(rgba(getComputedStyle(node).backgroundColor))
        for(const color of chain.reverse())bg=blend(color,bg)
        const fg=blend(rgba(getComputedStyle(el).color),bg),a=lum(fg),b=lum(bg),ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05)
        return ratio<4.5?[{text:el.textContent.trim().slice(0,80),ratio,color:getComputedStyle(el).color,bg}]:[]
      })
    })
    assert.deepEqual(failures,[],label+' '+JSON.stringify(failures))
  }
  for(const theme of ['light','dark']) {
    await page.evaluate(value=>{document.documentElement.className=value},theme)
    await page.waitForFunction(value=>document.querySelector('.tm-overlay').classList.contains('tm-'+value),theme)
    for(const tab of ['overview','accounts','history','agents','report']) {
      await page.locator('[data-tab='+tab+']').click()
      await page.mouse.move(1000,700)
      await check(theme+' '+tab)
    }
    await button(page,'Settings').click()
    await check(theme+' settings')
    await button(page,'Close').click()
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
