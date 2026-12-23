import test from 'node:test'
import assert from 'node:assert/strict'
import {track} from '../src/tracking.js'
import {deriveQuotas} from '../src/quotas.js'
import {compactQuota,suggest,minute} from '../src/model.js'
const now=Date.UTC(2026,11,16)
function fixture(week=100) {
  return {instanceId:'A',driver:'codex',usageLimits:{checkedAt:new Date(now).toISOString(),
    windows:[{id:'5h',usedPercent:5},{id:'weekly',kind:'weekly',usedPercent:week}]}}
}
test('a full weekly window overrides a healthy session in either order',()=>{
  const p=fixture()
  for (let i=0;i<2;i++) {
    const {rows}=deriveQuotas(track([], [p],now).rows,now)
    assert.equal(compactQuota(rows[0]).used,100)
    assert.equal(suggest(rows),undefined)
    p.usageLimits.windows.reverse()
  }
})
test('all views wait for a new check after disabling or disappearance',()=>{
  const p=fixture(10)
  const {cache}=track([], [p],now)
  for(const providers of [[],[{...p,enabled:false}]]) {
    const offline=track(cache,providers,now)
    const back=track(offline.cache,[p],now+minute)
    const {rows}=deriveQuotas(back.rows,now+minute)
    assert.equal(back.rows[0].live,false)
    assert.equal(rows[0].groups[0].windows[0].stale,true)
    assert.equal(compactQuota(rows[0]),null)
    assert.equal(suggest(rows),undefined)
    const fresh=fixture(10)
    fresh.usageLimits.checkedAt=new Date(now+minute).toISOString()
    const active=deriveQuotas(track(back.cache,[fresh],now+minute).rows,now+minute)
    assert.equal(suggest(active.rows).score,90)
  }
})
test('a snapshot without a timestamp is never a fresh recommendation',()=>{
  const p=fixture(10)
  delete p.usageLimits.checkedAt
  const {rows}=deriveQuotas(track([], [p],now).rows,now)
  assert.equal(suggest(rows),undefined)
  assert.equal(compactQuota(rows[0]),null)
})
test('samples for removed accounts are released and do not mutate tracking storage',()=>{
  const p=fixture(10)
  p.usageLimits.windows[0].resetsAt=new Date(now+minute).toISOString()
  const t=track([], [p],now)
  const original=structuredClone(t)
  const live=deriveQuotas(t.rows,now)
  assert.equal(live.samples.size,1)
  assert.equal(deriveQuotas([],now,live.samples).samples.size,0)
  assert.deepEqual(t,original)
})

test('partial snapshots retain a blocked week without renewing its timestamp',()=>{
  const initial=track([], [fixture()],now)
  const partial=fixture()
  partial.usageLimits.windows.pop()
  const at=now+minute
  partial.usageLimits.checkedAt=new Date(at).toISOString()
  const result=track(initial.cache,[partial],at)
  const {rows}=deriveQuotas(result.rows,at)
  const week=rows[0].groups[0].windows[1]
  assert.equal(week.savedAt,now)
  assert.equal(week.used,100)
  assert.equal(week.stale,true)
  assert.equal(compactQuota(rows[0]),null)
  assert.equal(suggest(rows),undefined)
  const full=fixture(20)
  full.usageLimits.checkedAt=new Date(at+minute).toISOString()
  const next=track(result.cache,[full],at+minute)
  assert.equal(suggest(deriveQuotas(next.rows,at+minute).rows).score,80)
  const expired=track(result.cache,[],now+30*1440*minute)
  assert.equal(expired.rows[0].groups[0].windows.length,1)
})
test('first sighting while disabled persists a barrier even without a measurement',()=>{
  const off=track([], [{driver:'codex',instanceId:'A',enabled:false}],now+minute)
  const back=track(structuredClone(off.cache),[fixture(10)],now+2*minute)
  assert.equal(back.rows[0].live,false)
  assert.equal(suggest(deriveQuotas(back.rows,now+2*minute).rows),undefined)
  const fresh=fixture(10)
  fresh.usageLimits.checkedAt=new Date(now+3*minute).toISOString()
  assert.equal(track(back.cache,[fresh],now+3*minute).rows[0].live,true)
})
