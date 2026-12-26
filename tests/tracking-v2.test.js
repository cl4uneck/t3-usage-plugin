import test from 'node:test'
import assert from 'node:assert/strict'
import {minute} from '../src/model.js'
import {TRACKING_SCHEMA,loginFingerprint,migrateTracking,removeProfileSnapshot,track} from '../src/tracking.js'
import {clearStorageHealth,getStorageHealth,getStored,listStoredKeys,removeStored,resetStorageCache,setStored} from '../src/storage.js'

const now=Date.UTC(2026,11,16,12)
const short={id:'5h',usedPercent:35,unit:'percent',required:false,models:['model-a'],windowDurationMins:300}
const weekly={id:'week',usedPercent:90,kind:'weekly'}
const limits=(at,windows=[short,weekly])=>({checkedAt:new Date(at).toISOString(),windows})
const provider={instanceId:'same',driver:'codex',usageLimits:limits(now)}

test('matching instance IDs stay isolated by environment and driver',()=>{
  const a=track([], [provider],now,{environmentId:'a'})
  const b=track(a.cache,[{...provider,usageLimits:limits(now,[weekly])}],now,{environmentId:'b'})
  assert.equal(b.cache.length,1)
  assert.equal(b.cache[0].environmentId,'b')
  assert.deepEqual(b.rows[0].groups[0].windows.map(w=>w.key),['week'])
  assert.deepEqual(track(migrateTracking(a.cache,now,'a'),null,now,{environmentId:'b'}).rows,[])
  const other=track(a.cache,[{...provider,driver:'pi',usageLimits:null}],now,{environmentId:'a'})
  assert.deepEqual(other.rows[0].groups,[])
  assert.equal(other.rows[1].status,'missing')
})

test('only explicit account identities supply a fingerprint and only the hash is saved',()=>{
  const value=['private','example.invalid'].join('@')
  const profile={...provider,displayName:'Private Name',token:'private-token'}
  assert.equal(loginFingerprint(profile),null)
  assert.equal(loginFingerprint({accountId:'hello'}),'4f9f2cab')
  for(const identity of [{accountId:value},{accountEmail:value},{loginId:value},{account:{id:value}},
    {usageLimits:{accountId:value}},{usageLimits:{account:value}},{profileId:value}]) {
    const p={...profile,...identity,usageLimits:{...profile.usageLimits,...identity.usageLimits}}
    const {cache}=track([], [p],now)
    assert.match(cache[0].loginHash,/^[a-f0-9]{8}$/)
    assert.equal(cache[0].loginHash,loginFingerprint(p))
    assert.doesNotMatch(JSON.stringify(cache),/private|example\.invalid/i)
  }
  const annotated={id:'shared',label:value,models:[value,'model-a'],usedPercent:30}
  const {cache}=track([], [{...profile,usageLimits:limits(now,[annotated])}],now)
  assert.doesNotMatch(JSON.stringify(cache),/private|example\.invalid/i)
  assert.deepEqual(cache[0].groups[0].windows[0].models,['model-a'])
})

test('login change drops old windows and never borrows the old check on an error',()=>{
  const first=track([], [{...provider,accountId:'first'}],now)
  const next={...provider,accountId:'second',usageLimits:limits(now+minute,[short])}
  const changed=track(first.cache,[next],now+minute)
  assert.equal(changed.rows[0].loginChanged,true)
  assert.equal(changed.cache[0].loginGen,2)
  assert.deepEqual(changed.rows[0].groups[0].windows.map(w=>w.key),['5h'])
  assert.equal(track(changed.cache,[next],now+minute).rows[0].loginChanged,false)
  const error=track(first.cache,[{...next,usageLimits:{error:'offline'}}],now+minute)
  for(const item of [error.rows[0],error.cache[0]]) {
    assert.deepEqual(item.groups,[])
    assert.equal(item.checked,undefined)
    assert.equal(item.loginGen,2)
  }
  assert.equal(track(error.cache,[{...next,usageLimits:limits(now+2*minute,[short])}],now+2*minute).rows[0].live,true)
})

test('a provider counter jump increments once and delayed generations cannot overwrite the new login',()=>{
  const old={...provider,loginGeneration:0}
  const first=track([], [old],now)
  const next={...provider,loginGeneration:7,usageLimits:limits(now+minute,[short])}
  const changed=track(first.cache,[next],now+minute)
  assert.equal(changed.rows[0].loginChanged,true)
  assert.equal(changed.cache[0].loginGen,2)
  assert.equal(changed.cache[0].groups[0].windows.length,1)
  assert.deepEqual(track(changed.cache,[next],now+minute).cache,changed.cache)
  assert.deepEqual(track(changed.cache,[{...old,usageLimits:limits(now+2*minute)}],now+2*minute).cache,changed.cache)
})

test('v1 migration preserves original times and metadata and rejects invalid or expired input',()=>{
  const w={key:'short',label:'5h',used:10,reset:now-minute,savedAt:now-2*minute,
    kind:'session',unit:'percent',required:false,models:['model-a'],windowDurationMins:300}
  const legacy={id:'same',driver:'codex',checked:now-minute,expires:now+minute,
    groups:[{name:'Codex',windows:[w,{...w,savedAt:'bad'}]}],displayName:'private'}
  const migrated=migrateTracking([null,legacy,{...legacy,expires:now},{...legacy,checked:undefined},
    {...legacy,checked:now+2*minute},{...legacy,groups:[]}],now,'a')
  assert.equal(TRACKING_SCHEMA,2)
  assert.equal(migrated.schema,2)
  assert.equal(migrated.environmentId,'a')
  assert.equal(migrated.snapshots.length,1)
  const [saved]=migrated.snapshots
  assert.equal(saved.checked,legacy.checked)
  assert.equal(saved.expires,legacy.expires)
  assert.deepEqual(saved.groups[0].windows,[w])
  assert.doesNotMatch(JSON.stringify(migrated),/private/)
  assert.deepEqual(migrateTracking(migrated,now),migrated)
  assert.deepEqual(track(migrated,null,now,{environmentId:'a'}).cache,migrated.snapshots)
  for(const bad of [null,'broken',{}, {schema:3,snapshots:[legacy]},{schema:2,snapshots:{}}])
    assert.deepEqual(migrateTracking(bad,now).snapshots,[])
})

test('live metadata survives partial replies without refreshing omitted windows',()=>{
  const first=track([], [provider],now)
  const partial=track(first.cache,[{...provider,usageLimits:limits(now+minute,[weekly])}],now+minute)
  const retained=partial.cache[0].groups[0].windows.find(w=>w.key==='5h')
  assert.deepEqual(retained,{key:'5h',label:'5h',used:35,reset:null,unit:'percent',required:false,
    models:['model-a'],windowDurationMins:300,savedAt:now})
})

test('list failure, absence and explicit deletion have separate effects',()=>{
  const {cache}=track([], [provider],now)
  const failed=track(cache,null,now+minute)
  assert.deepEqual(failed.cache,cache)
  assert.equal(failed.rows[0].live,false)
  assert.equal(failed.rows[0].listError,true)
  assert.equal(failed.rows[0].status,'enabled')
  const absent=track(cache,[],now+minute)
  assert.equal(absent.rows[0].status,'missing')
  assert.equal(track(absent.cache,null,now+minute).rows[0].status,'missing')
  assert.deepEqual(track(cache,[{...provider,removed:true}],now),{rows:[],cache:[]})
  assert.deepEqual(track(cache,null,now,{removedIds:['same']}),{rows:[],cache:[]})
  assert.deepEqual(track(cache,[provider],now,{removedIds:new Set(['same'])}),{rows:[],cache:[]})
  assert.deepEqual(removeProfileSnapshot(cache,'pi','same'),cache)
  assert.deepEqual(removeProfileSnapshot(cache,'codex','same'),[])
  assert.deepEqual(removeProfileSnapshot(migrateTracking(cache,now),'codex','same').snapshots,[])
  assert.equal(cache.length,1)
})

test('corruption and failed writes are observable without losing in-memory values',t=>{
  const previous=globalThis.window
  const data=new Map([['other:bad','unrelated'],['t3-usage-monitor:bad','{']])
  let blocked=true
  function check() {
    if(blocked) throw new DOMException('full','QuotaExceededError')
  }
  globalThis.window={localStorage:{
    get length(){ return data.size },
    key:i=>[...data.keys()][i],
    getItem:key=>data.get(key)??null,
    setItem(key,value){ check(); data.set(key,value) },
    removeItem(key){ check(); data.delete(key) }
  }}
  t.after(()=>{
    if(previous===undefined) delete globalThis.window
    else globalThis.window=previous
    resetStorageCache()
    clearStorageHealth()
  })
  assert.equal(getStored('bad','fallback'),'fallback')
  assert.equal(getStored('bad',42,true),42)
  assert.deepEqual(getStorageHealth().corruptedKeys,['bad'])
  setStored('tracking-a',{n:1})
  assert.equal(getStorageHealth().writeErrors,1)
  assert.equal(getStorageHealth().lastError,'QuotaExceededError')
  assert.deepEqual(getStored('tracking-a',null,true),{n:1})
  assert.deepEqual(listStoredKeys('tracking-'),['tracking-a'])
  assert.deepEqual(listStoredKeys().sort(),['bad','tracking-a'])
  assert.equal(removeStored('tracking-a'),false)
  assert.equal(getStorageHealth().writeErrors,2)
  assert.deepEqual(getStored('tracking-a'),{n:1})
  blocked=false
  setStored('bad',123)
  assert.equal(getStored('bad',null,true),123)
  assert.equal(removeStored('bad'),true)
  assert.equal(getStored('bad',null),null)
  clearStorageHealth()
  assert.deepEqual(getStorageHealth(),{corruptedKeys:[],writeErrors:0,lastError:null})
  assert.equal(getStorageHealth(),getStorageHealth())
})
