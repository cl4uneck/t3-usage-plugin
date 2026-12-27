import test from 'node:test'
import assert from 'node:assert/strict'
import {buildSync} from 'esbuild'
import {chromium} from 'playwright-core'
import {track} from '../src/tracking.js'
import {deriveQuotas} from '../src/quotas.js'
import {compactQuota,suggest,totals} from '../src/model.js'
import {checkForUpdates,shouldCheckUpdates} from '../src/updates.js'
import {getStored,resetStorageCache,getStorageHealth,clearStorageHealth} from '../src/storage.js'

const now=Date.UTC(2026,11,16,12)
const account=i=>({instanceId:String(i),driver:'codex',usageLimits:{checkedAt:new Date(now).toISOString(),windows:[{id:'5h',usedPercent:25}]}})

test('LAB-01: partial initial snapshot cannot recommend a missing weekly window',()=>{
  const result=deriveQuotas(track([], [account(1)],now).rows,now)
  assert.equal(result.rows[0].groups[0].windows.length,1)
  assert.equal(suggest(result.rows),undefined)
})
test('LAB-01: unknown model with one group uses its tightest fresh window',()=>{
  const row={driver:'codex',groups:[{name:'Codex',windows:[{used:20,stale:false},{used:80,stale:false}]}]}
  assert.equal(compactQuota(row,'unknown-model').used,80)
})
test('LAB-01: null and partial pricing are marked unpriced without fabricated sums',()=>{
  assert.deepEqual([totals([{costUsd:null}]).priced,totals([{costUsd:null}]).unpriced],[false,true])
  const sum=totals([{costUsd:2},{costUsd:null}])
  assert.deepEqual([sum.cost,sum.priced,sum.unpriced],[2,true,true])
})
test('LAB-01: corrupted localStorage cache recovers',()=>{
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'window')
  globalThis.window={localStorage:{getItem:()=>'{bad'}}
  try {
    resetStorageCache();clearStorageHealth()
    assert.deepEqual(getStored('broken',{safe:true}),{safe:true})
    assert.ok(getStorageHealth().corruptedKeys.includes('broken'))
  } finally {resetStorageCache();clearStorageHealth();if(descriptor) Object.defineProperty(globalThis,'window',descriptor); else delete globalThis.window}
})
test('LAB-01: unavailable source and RPC error retain last reading',()=>{
  const first=track([], [account(1)],now)
  for(const source of [null,[{...account(1),usageLimits:{...account(1).usageLimits,error:'offline'}}]]) {
    const result=track(first.cache,source,now+1000)
    assert.equal(result.rows[0].groups[0].windows[0].used,25)
    assert.equal(result.rows[0].live,false)
  }
})
test('LAB-01: zero and many accounts are deterministic',()=>{
  assert.deepEqual(track([],[],now).rows,[])
  const input=Array.from({length:12},(_,i)=>account(i))
  assert.deepEqual(track([],input,now),track([],input,now))
  assert.equal(track([],input,now).rows.length,12)
})
test('UPD-01: release, offline, rate limit and future cache guard',async()=>{
  const check=fetchImpl=>checkForUpdates({currentVersion:'1.0.0',now,fetchImpl})
  assert.equal((await check(async()=>({ok:true,json:async()=>[{tag_name:'v1.1.0'}]}))).latest.version,'1.1.0')
  for(const fetchImpl of [async()=>{throw Error('offline')},async()=>({ok:false,status:429})])
    assert.deepEqual(await check(fetchImpl),{status:'error',checkedAt:now,latest:null})
  assert.equal(shouldCheckUpdates({checkedAt:now+300001},now),true)
})

const fixture=buildSync({stdin:{resolveDir:process.cwd(),loader:'jsx',contents:`
import React from 'react'; import {createRoot} from 'react-dom/client'; import {flushSync} from 'react-dom';
import {useClock,useTracking,useUpdateCheck,isT3VersionMismatch} from './src/host.jsx';
import {setStored} from './src/storage.js';
let root, ticks=0, reads=0, writes=0, mode='ok', fetches=0;
const intervals=new Map(), timeouts=new Map(), listeners=new Map(); let next=1, hidden=false;
Object.defineProperty(document,'hidden',{get:()=>hidden,configurable:true});
Object.defineProperty(document,'visibilityState',{get:()=>hidden?'hidden':'visible',configurable:true});
for(const target of [window,document]) { const add=target.addEventListener.bind(target), remove=target.removeEventListener.bind(target);
 target.addEventListener=(type,fn,opts)=>{let set=listeners.get(target===window?'w:'+type:'d:'+type); if(!set) listeners.set(target===window?'w:'+type:'d:'+type,set=new Set()); set.add(fn);add(type,fn,opts)};
 target.removeEventListener=(type,fn,opts)=>{listeners.get(target===window?'w:'+type:'d:'+type)?.delete(fn);remove(type,fn,opts)};
}
window.setInterval=(fn)=>{const id=next++;intervals.set(id,fn);return id}; window.clearInterval=id=>intervals.delete(id);
window.setTimeout=(fn)=>{const id=next++;timeouts.set(id,fn);return id}; window.clearTimeout=id=>timeouts.delete(id);
const get=Storage.prototype.getItem, set=Storage.prototype.setItem;
Storage.prototype.getItem=function(k){reads++;return get.call(this,k)}; Storage.prototype.setItem=function(k,v){writes++;return set.call(this,k,v)};
window.fetch=()=>{fetches++; if(mode==='pending') return new Promise(()=>{}); if(mode==='offline') return Promise.reject(Error('offline')); if(mode==='429') return Promise.resolve({ok:false,status:429}); return Promise.resolve({ok:true,json:async()=>[{tag_name:'v1.1.0'}]})};
const providers=[{instanceId:'A',driver:'codex',usageLimits:{checkedAt:new Date().toISOString(),windows:[{id:'5h',usedPercent:25}]}}];
const map=new Map([['test',providers]]); let update;
function App({enabled=true,dismissed=null}) {const time=useClock();ticks++;useTracking('test',map,null,time);update=useUpdateCheck({enabled,currentVersion:'1.0.0',now:time,dismissedUpdate:dismissed});return null}
window.lab={mount:(props={})=>{root=createRoot(document.getElementById('root'));flushSync(()=>root.render(<App {...props}/>))},render:(props={})=>flushSync(()=>root.render(<App {...props}/>)),unmount:()=>flushSync(()=>root.unmount()),
 hide:v=>{hidden=v;document.dispatchEvent(new Event('visibilitychange'))},fire:()=>{for(const fn of [...intervals.values()])flushSync(fn)},expire:()=>{for(const fn of [...timeouts.values()])fn()},
 stats:()=>({ticks,reads,writes,intervals:intervals.size,timeouts:timeouts.size,listeners:['d:visibilitychange','w:storage'].reduce((n,k)=>n+(listeners.get(k)?.size||0),0),fetches,update}),
 setMode:v=>{mode=v},setCache:v=>setStored('update-check-v1',v), mismatch:isT3VersionMismatch};
`},bundle:true,write:false,define:{'process.env.NODE_ENV':'"production"'}}).outputFiles[0].text

test('PERF-01 and UPD-01: source hooks pause, clean up and manage update state',async t=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined,headless:true})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  await page.route('https://monitor.test/',route=>route.fulfill({contentType:'text/html',body:'<div id="root"></div>'}))
  await page.goto('https://monitor.test/')
  await page.addScriptTag({content:fixture})
  await page.evaluate(()=>lab.mount({enabled:false}))
  const before=await page.evaluate(()=>lab.stats())
  assert.equal(before.fetches,0)
  await page.evaluate(()=>{lab.hide(true);lab.fire()})
  const hidden=await page.evaluate(()=>lab.stats())
  assert.equal(hidden.intervals,0);assert.equal(hidden.ticks,before.ticks)
  await page.evaluate(()=>{lab.hide(false);lab.fire()})
  assert.ok((await page.evaluate(()=>lab.stats())).ticks>hidden.ticks)
  const stable=await page.evaluate(()=>{const a=lab.stats();for(let i=0;i<500;i++)lab.render({enabled:false});return [a,lab.stats()]})
  assert.equal(stable[0].reads,stable[1].reads);assert.equal(stable[0].writes,stable[1].writes)
  await page.evaluate(()=>lab.unmount())
  const cdp=await page.context().newCDPSession(page)
  await cdp.send('HeapProfiler.collectGarbage')
  const baseline=(await cdp.send('Runtime.getHeapUsage')).usedSize
  for(let i=0;i<10;i++) {
    const s=await page.evaluate(async()=>{lab.mount({enabled:false});lab.unmount();await Promise.resolve();return lab.stats()})
    assert.deepEqual([s.intervals,s.timeouts,s.listeners],[0,0,0])
  }
  await cdp.send('HeapProfiler.collectGarbage')
  const retained=(await cdp.send('Runtime.getHeapUsage')).usedSize-baseline
  assert.ok(retained<2*1024*1024, "excessive retained heap: "+retained)
  assert.deepEqual(await page.evaluate(()=>[lab.mismatch('1.0.0','0.9.0'),lab.mismatch('1.0.0','1.1.0')]),
    [{builtFor:'1.0.0',running:'0.9.0'},{builtFor:'1.0.0',running:'1.1.0'}])
  await page.evaluate(()=>lab.mount())
  await page.waitForFunction(()=>lab.stats().update?.version==='1.1.0')
  await page.evaluate(()=>lab.render({dismissed:'1.1.0'}))
  assert.equal((await page.evaluate(()=>lab.stats())).update,null)
  await page.evaluate(()=>{localStorage.setItem('dismissedUpdate','1.1.0');lab.unmount();lab.mount({dismissed:localStorage.getItem('dismissedUpdate')})})
  assert.equal((await page.evaluate(()=>lab.stats())).update,null)
  const previousFetches=(await page.evaluate(()=>lab.stats())).fetches
  await page.evaluate(()=>{lab.unmount();lab.setCache(null);lab.setMode('pending');lab.mount()})
  const pending=await page.evaluate(()=>lab.stats())
  assert.ok(pending.fetches>previousFetches);assert.ok(pending.timeouts>0)
  await page.evaluate(()=>lab.expire())
  await page.waitForFunction(()=>lab.stats().timeouts===0)
  assert.equal((await page.evaluate(()=>lab.stats())).update,null)
  await page.evaluate(()=>lab.unmount())
})



