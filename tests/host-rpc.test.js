import test from 'node:test'
import assert from 'node:assert/strict'
import {buildSync} from 'esbuild'
import {removeProfileSnapshot,TRACKING_SCHEMA} from '../src/tracking.js'
const code=buildSync({entryPoints:['./src/host.jsx'],format:'esm',bundle:true,write:false,platform:'node'}).outputFiles[0].text
const {DEFAULT_PREFS,normalizePrefs,buildUsageInput,detectCapabilities,adaptUsageView}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'))

test('new preferences are sanitized and bounded',()=>{
  const d=normalizePrefs({})
  for(const k of ['hiddenAccounts','hiddenGroups','favoriteAccounts','colorThresholds','historyRetentionDays','gridPreset','widgetLayout','enableSecondaryWindow']) assert.deepEqual(d[k],DEFAULT_PREFS[k])
  const p=normalizePrefs({hiddenAccounts:['a','a',1],hiddenGroups:['g',null],favoriteAccounts:['b','b'],colorThresholds:{danger:5,warn:40},historyRetentionDays:1000,gridPreset:'spending',widgetLayout:[{id:'x',visible:true,size:'sm',order:2,extra:1},{id:'bad'}],enableSecondaryWindow:true})
  assert.deepEqual([p.hiddenAccounts,p.hiddenGroups,p.favoriteAccounts],[['a'],['g'],['b']])
  assert.deepEqual(p.colorThresholds,{danger:5,warn:40})
  assert.equal(p.historyRetentionDays,365)
  assert.equal(normalizePrefs({historyRetentionDays:-1}).historyRetentionDays,7)
  assert.deepEqual(normalizePrefs({colorThresholds:{danger:30,warn:20}}).colorThresholds,{warn:25,danger:10})
  assert.equal(normalizePrefs({gridPreset:'invalid',enableSecondaryWindow:1}).gridPreset,'default')
  assert.equal(normalizePrefs({enableSecondaryWindow:1}).enableSecondaryWindow,false)
  assert.deepEqual(p.widgetLayout,[{id:'x',visible:true,size:'sm',order:2}])
  assert.equal(p.enableSecondaryWindow,true)
  for(const gridPreset of ['default','compact','all-accounts','spending']) assert.equal(normalizePrefs({gridPreset}).gridPreset,gridPreset)
})

test('range aliases preserve existing windows',()=>{
  const now=Date.UTC(2026,4,20,12)
  const day=buildUsageInput('day',now)
  assert.equal(day.resolution,'day')
  assert.equal(day.sinceDay,day.untilDay)
  assert.equal(buildUsageInput('24h',now).resolution,'hour')
  for(const [a,b] of [['week','7d'],['month','30d']]) assert.deepEqual(buildUsageInput(a,now),buildUsageInput(b,now))
  assert.equal(buildUsageInput('90d',now).resolution,'day')
})

test('capabilities and environment isolation',()=>{
  const c=detectCapabilities({hasRefreshRpc:true,hasSecondaryWindow:true,hasProvidersMap:true,hasUsageView:true})
  assert.equal(c.hasRefreshRpc,true); assert.equal(c.hasSecondaryWindow,true)
  assert.equal(detectCapabilities().hasSecondaryWindow,false)
  const view={environments:[{environmentId:'a',summary:{buckets:[{output:1}]}},{environmentId:'b',summary:{buckets:[{output:2}]}}]}
  assert.deepEqual(adaptUsageView(view,'a').summary.buckets,[{output:1}])
  assert.deepEqual(adaptUsageView(view,'b').summary.buckets,[{output:2}])
  assert.equal(adaptUsageView(view,'missing').status,'unavailable')
})

test('removeProfileSnapshot preserves v2 envelope and unrelated snapshots',()=>{
  const env={schema:TRACKING_SCHEMA,environmentId:'env-a',snapshots:[
    {driver:'codex',id:'acc-1',environmentId:'env-a'},
    {driver:'codex',id:'acc-2',environmentId:'env-a'},
    {driver:'claudeAgent',id:'acc-1',environmentId:'env-a'}
  ]}
  assert.deepEqual(removeProfileSnapshot(env,'codex','acc-1'),{
    schema:TRACKING_SCHEMA,environmentId:'env-a',snapshots:[
      {driver:'codex',id:'acc-2',environmentId:'env-a'},
      {driver:'claudeAgent',id:'acc-1',environmentId:'env-a'}
    ]
  })
  assert.deepEqual(removeProfileSnapshot(env.snapshots,'codex','acc-1'),[
    {driver:'codex',id:'acc-2',environmentId:'env-a'},
    {driver:'claudeAgent',id:'acc-1',environmentId:'env-a'}
  ])
})
