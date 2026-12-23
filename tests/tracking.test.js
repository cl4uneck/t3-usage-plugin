import test from 'node:test'
import assert from 'node:assert/strict'
import {track} from '../src/tracking.js'
import {minute} from '../src/model.js'

const now=Date.UTC(2026,11,16,12)
const account={instanceId:'A',driver:'codex',displayName:'private name',token:'private token',
  usageLimits:{checkedAt:new Date(now).toISOString(),windows:[{id:'5h',usedPercent:75,resetsAt:new Date(now+minute).toISOString()}]}}
const {cache}=track([], [account],now)
test('snapshot is stable and excludes credentials and display names',()=>{
  assert.doesNotMatch(JSON.stringify(cache),/private/)
  assert.deepEqual(track(JSON.parse(JSON.stringify(cache)),[account],now+minute).cache,cache)
})
test('disabled, missing, expired reset and re-enabled with fresh measurements',()=>{
  const off=track(cache,[{...account,enabled:false,usageLimits:null}],now+2*minute)
  assert.equal(off.rows[0].status,'disabled')
  assert.equal(off.rows[0].live,false)
  assert.equal(off.rows[0].groups[0].windows[0].used,75)
  const absent=track(off.cache,[],now+3*minute)
  assert.equal(absent.rows[0].status,'missing')
  const back=track(absent.cache,[{...account,usageLimits:{checkedAt:new Date(now+4*minute).toISOString(),windows:[{id:'5h',usedPercent:8}]}}],now+4*minute)
  assert.equal(back.rows[0].live,true)
  assert.equal(back.rows[0].groups[0].windows[0].used,8)
  assert.equal(track(cache,[],now+31*1440*minute).rows.length,0)
})
test('errors and old readings cannot replace a newer snapshot',()=>{
  for(const changes of [{error:'offline'},{checkedAt:new Date(now-minute).toISOString()}]){
    const out=track(cache,[{...account,usageLimits:{...account.usageLimits,...changes}}],now)
    assert.equal(out.rows[0].live,false)
    assert.deepEqual(out.cache,cache)
  }
})
for(const [status,providers] of [['disabled',[{...account,enabled:false}]],['missing',[]]]) {
  test(status+' needs a strictly newer check after returning',()=>{
    const off=track(cache,providers,now+1000)
    const back=track(JSON.parse(JSON.stringify(off.cache)),[account],now+2000)
    assert.equal(back.rows[0].live,false)
    assert.equal(track(back.cache,[account],now+3000).rows[0].live,false)
    const fresh={...account,usageLimits:{...account.usageLimits,checkedAt:new Date(now+4000).toISOString()}}
    assert.equal(track(back.cache,[fresh],now+4000).rows[0].live,true)
  })
}

test('partial first snapshot does not invent a weekly window and later adds it',()=>{
  const first=track([], [account],now)
  assert.deepEqual(first.cache[0].groups[0].windows.map(w=>w.key),['5h'])
  const next={...account,usageLimits:{checkedAt:new Date(now+minute).toISOString(),windows:[
    ...account.usageLimits.windows,{id:'weekly',kind:'weekly',usedPercent:25}]}}
  const result=track(first.cache,[next],now+minute)
  assert.deepEqual(result.cache[0].groups[0].windows.map(w=>w.key),['5h','weekly'])
})
test('a matching cache entry without a timestamp cannot block a live account',()=>{
  const previous=[{id:'A',driver:'codex',expires:now+600000,groups:[],token:'secret-tok',displayName:'Leaked Name'}]
  const result=track(previous,[{...account,displayName:'Live',enabled:true}],now)
  assert.equal(result.rows[0].live,true)
  assert.equal(result.rows[0].groups[0].windows[0].used,75)
  assert.deepEqual(result.cache,cache)
  assert.doesNotMatch(JSON.stringify(result.cache),/secret-tok|Leaked Name/)
})
test('retained cache entries strip extra fields at every level',()=>{
  const injected=structuredClone(cache)
  const [item]=injected,[group]=item.groups,[window]=group.windows
  for(const entry of [item,group,window]) Object.assign(entry,{token:'x',displayName:'y',extra:true})
  const offline=[{...account,usageLimits:null}]
  assert.deepEqual(track(injected,offline,now).cache,track(cache,offline,now).cache)
})
test('corrupted cache entries cannot prevent recovery of live providers',()=>{
  const bad=[null,42,{}, {id:'a'}, {id:'a',driver:'codex',expires:now+10000,groups:'bad'},
    {id:'b',driver:'codex',expires:now+10000,groups:[null,{name:'X',windows:'bad'},
      {name:'Y',windows:[null,{key:'k',used:NaN}]}]}]
  for(const previous of ['corrupted',bad]) {
    const result=track(previous,[account],now)
    const live=result.rows.find(r=>r.id==='A')
    assert.equal(live.live,true)
    assert.equal(live.groups[0].windows[0].used,75)
    assert.ok(result.cache.some(r=>r.id==='A'))
  }
})
