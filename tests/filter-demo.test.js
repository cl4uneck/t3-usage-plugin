import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {demoRunEvents,demoHistoryBuckets} from '../src/demo.js'
import {buildRunTree} from '../src/runs.js'
import {createHistoryStore,mergeHistoryBuckets,queryHistory} from '../src/historyStore.js'

const compiled=await build({entryPoints:['src/Filter.jsx'],bundle:true,write:false,format:'esm',platform:'node'})
const {filterRows}=await import('data:text/javascript;base64,'+Buffer.from(compiled.outputFiles[0].contents).toString('base64'))
const rows=[
  {id:'one',driver:'codex',groups:[{name:'Primary'},{name:'Shared'}]},
  {id:'two',driver:'codex',groups:[{name:'Primary'}]},
  {id:'three',driver:'antigravity',groups:[{name:'Shared'}]}
]
const ids=items=>items.map(row=>row.id)

test('filter modes and visibility restrictions compose',()=>{
  assert.deepEqual(ids(filterRows(rows,{})),['one','two','three'])
  assert.deepEqual(ids(filterRows(rows,{scope:'chat',account:'two'})),['two'])
  assert.deepEqual(ids(filterRows(rows,{scope:'all',driver:'codex',account:'one'})),['one'])
  assert.deepEqual(ids(filterRows(rows,{scope:'favorites',favoriteAccounts:['one','three']})),['one','three'])
  assert.deepEqual(ids(filterRows(rows,{scope:'multiInstance',selectedAccounts:['two','three']})),['two','three'])
  assert.deepEqual(ids(filterRows(rows,{hiddenDrivers:['codex']})),['three'])
  assert.deepEqual(ids(filterRows(rows,{hiddenAccounts:['two']})),['one','three'])
  const filtered=filterRows(rows,{hiddenGroups:['Shared']})
  assert.deepEqual(filtered[0].groups.map(group=>group.name),['Primary'])
  assert.deepEqual(filtered[2].groups,[])
  assert.equal(rows[0].groups.length,2)
})

test('demo run events build an inclusive tree and expose valid stream metrics',()=>{
  const tree=buildRunTree(demoRunEvents(Date.parse('2026-12-23T12:00:00Z')))
  assert.equal(tree.totalTokens,1000)
  assert.equal(tree.roots[0].ownTokens,600)
  assert.deepEqual(tree.roots[0].children.map(child=>child.totalTokens),[250,150])
  assert.ok(tree.roots[0].attempts[0].metrics.outputTps>0)
  assert.equal(tree.roots[0].attempts[0].metrics.ttftMs,500)
  assert.equal(tree.roots[0].children[1].attempts[0].metrics.outputTps,null)
  assert.equal(tree.roots[0].children[1].attempts[0].metrics.ttftMs,null)
})

test('demo history merges and supports calendar periods and cost provenance',()=>{
  const now=Date.parse('2026-12-23T12:00:00Z')
  const buckets=demoHistoryBuckets(now)
  const store=mergeHistoryBuckets(createHistoryStore(),buckets,{observedAt:now})
  assert.equal(store.entries.length,buckets.length)
  const [day,week,month]=['day','week','month'].map(range=>queryHistory(store,{range,now}).totals)
  assert.ok(day.tokens>0 && week.tokens>day.tokens && month.tokens>week.tokens)
  assert.ok(month.reasoningInOutput>0 && month.reportedCostUsd>0 && month.estimatedCostUsd>0)
})
