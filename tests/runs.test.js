import test from 'node:test'
import assert from 'node:assert/strict'
import {buildRunTree,buildLineageTree,computeAttemptStreamMetrics} from '../src/runs.js'

const events=[
  {eventId:1,runId:'A',parentRunId:'root',kind:'delta',tokens:250,costUsd:2.5},
  {eventId:2,runId:'root',kind:'total',includesChildren:true,tokens:1000,costUsd:10},
  {eventId:3,runId:'B',parentRunId:'root',kind:'total',tokens:150,costUsd:1.5}
]

test('inclusive totals count each child once, even before its parent and after replay',()=>{
  const tree=buildRunTree(events)
  const [root]=tree.roots
  assert.equal(tree.totalTokens,1000)
  assert.equal(tree.totalCostUsd,10)
  assert.deepEqual([root.ownTokens,...root.children.map(c=>c.totalTokens)],[600,250,150])
  assert.equal(root.ownCostUsd,6)
  assert.equal(tree.coverage,1)
  for(const event of events) assert.deepEqual(buildRunTree([...events,event]),tree)
})

test('deltas and cumulative counters reconcile per attempt, including final cancellation',()=>{
  const source=[
    {kind:'delta',tokens:15,outputTokens:3},{kind:'delta',tokens:10,outputTokens:4},
    {kind:'total',tokens:25},{kind:'total',tokens:20},{kind:'delta',tokens:5},
    {kind:'cancel',tokens:30}
  ].map((e,i)=>Object.freeze({...e,eventId:i,runId:'a'}))
  const tree=buildRunTree([...source,...source])
  assert.equal(tree.totalTokens,30)
  const [attempt]=tree.roots[0].attempts
  assert.equal(attempt.status,'cancelled')
  assert.equal(attempt.outputTokens,7)
  assert.equal(tree.roots[0].attempts.length,1)
})

test('retry attempts stay visible and only charged failed attempts add to spend',()=>{
  const source=[
    {kind:'total',attemptId:'x',tokens:100,status:'failed'},
    {kind:'retry',attemptId:'y'},
    {kind:'total',attemptId:'y',tokens:20,status:'failed',billed:true},
    {kind:'retry'},
    {kind:'total',attemptId:'z',tokens:40,status:'completed'}
  ].map((e,i)=>({...e,eventId:i,runId:1}))
  const tree=buildRunTree(source)
  assert.equal(tree.totalTokens,60)
  assert.deepEqual(tree.roots[0].attempts.map(a=>a.counted),[false,true,true])
  assert.deepEqual(buildRunTree([...source,...source]),tree)
})

test('a closing retry marker can confirm spend before an anonymous replacement',()=>{
  const tree=buildRunTree([
    {runId:'r',kind:'delta',tokens:15},
    {runId:'r',kind:'retry',tokens:20,costUsd:1},
    {runId:'r',kind:'total',tokens:30,costUsd:2}
  ])
  assert.equal(tree.totalTokens,50)
  assert.equal(tree.totalCostUsd,3)
  assert.equal(tree.roots[0].attempts.length,2)
})

test('an unlinked child cannot prove the residual is the parent’s own usage',()=>{
  const tree=buildRunTree([events[0],events[1],{...events[2],parentRunId:'missing'}])
  assert.equal(tree.totalTokens,1000)
  assert.equal(tree.roots[0].ownTokens,0)
  assert.equal(tree.unknownShareTokens,750)
  assert.equal(tree.unknownShareCostUsd,7.5)
  assert.equal(tree.coverage,0.25)
  assert.equal(tree.orphans[0].runId,'B')
  const alone=buildRunTree([events[0]])
  assert.equal(alone.unknownShareTokens,250)
  assert.equal(alone.coverage,0)
})

test('nested children reconcile bottom up and circular links stay unassigned',()=>{
  const grandchild={runId:'C',parentRunId:'A',kind:'total',tokens:10}
  const nested=buildRunTree([...events,grandchild])
  assert.equal(nested.roots[0].ownTokens,590)
  assert.equal(nested.roots[0].children[0].totalTokens,260)
  const cycle=buildRunTree([grandchild,{...events[0],parentRunId:'C'}])
  assert.equal(cycle.unknownShareTokens,260)
  assert.equal(cycle.roots.length,0)
  assert.doesNotThrow(()=>JSON.stringify(cycle))
})

const stream={startedAt:100,firstContentTokenAt:450,completedAt:5100,toolPauseMs:1000,
  streaming:true,chunks:4,outputTokens:40}
test('stream throughput uses measured active time, TTFT uses the first content timestamp',()=>{
  const expected={outputTps:10,ttftMs:350,activeDurationMs:4000,reason:'ok'}
  assert.deepEqual(computeAttemptStreamMetrics(stream),expected)
  const tree=buildRunTree([{...stream,runId:'root',kind:'total'}])
  assert.deepEqual(tree.roots[0].attempts[0].metrics,expected)
  const unknown=computeAttemptStreamMetrics({...stream,toolPauseUnknown:true})
  assert.equal(unknown.outputTps,null)
  assert.equal(unknown.ttftMs,350)
  const missing=computeAttemptStreamMetrics({...stream,firstContentTokenAt:undefined})
  assert.equal(missing.outputTps,10)
  assert.equal(missing.ttftMs,null)
  assert.equal(missing.reason,'missing-timestamps')
})

test('batch, single fragments, invalid clocks and missing durations do not invent metrics',()=>{
  for(const [change,reason] of [
    [{streaming:false},'batch'],[{chunks:1},'single-fragment'],[{toolPauseMs:5000},'zero-duration'],
    [{completedAt:100,firstContentTokenAt:100},'zero-duration'],[{firstContentTokenAt:99},'clock-skew'],
    [{completedAt:90},'clock-skew'],[{startedAt:null},'missing-timestamps'],[{outputTokens:0},'single-fragment']
  ]) {
    const result=computeAttemptStreamMetrics({...stream,...change})
    assert.equal(result.reason,reason)
    assert.equal(result.outputTps,null)
    assert.equal(result.ttftMs,null)
  }
})


test('lineage deduplicates, nests, normalizes, sorts and totals',()=>{
  const tree=buildLineageTree([null,{}, {id:' ',status:'running'},
    {id:'root',title:'Root',status:'idle',startedAt:1000,completedAt:5000,model:'m',driver:'codex'},
    {id:'root',status:'failed'}, {id:'child',parentId:'root',title:'Child',status:'starting',startedAt:8000,model:'m',driver:'codex',tokens:12},
    {id:'new',status:'waiting',startedAt:9000,model:'n',durationMs:500,tokens:0},
    {id:'old',status:'pending',startedAt:6000}, {id:'failed',status:'error',startedAt:1000,updatedAt:2000},
    {id:'cancelled',status:'interrupted'}, {id:'unknown',status:'other'}],10000)
  assert.deepEqual([tree.total,tree.active,tree.completed,tree.failed,tree.cancelled],[7,3,2,1,1])
  assert.deepEqual(tree.roots.slice(0,2).map(n=>n.id),['new','old'])
  assert.equal(tree.roots.find(n=>n.id==='root').children[0].elapsedMs,2000)
  assert.equal(tree.roots.find(n=>n.id==='root').elapsedMs,4000)
  assert.equal(tree.roots[0].elapsedMs,500)
  assert.equal(tree.totalElapsedMs,11500)
  assert.equal(tree.totalTokens,12)
  assert.deepEqual(tree.models,[{model:'m',driver:'codex',count:2},{model:'n',driver:'',count:1}])
  assert.equal(buildLineageTree([{id:'a',tokens:0}]).totalTokens,null)
  assert.equal(buildLineageTree([{id:'a',startedAt:null}]).totalElapsedMs,null)
})
test('lineage detaches cycle members while preserving descendants',()=>{
  const tree=buildLineageTree([{id:'a',parentId:'b'},{id:'b',parentId:'a'}, {id:'c',parentId:'a'}, {id:'self',parentId:'self'}])
  assert.deepEqual(tree.roots.map(n=>n.id),['a','b','self'])
  assert.equal(tree.roots[0].children[0].id,'c')
})
