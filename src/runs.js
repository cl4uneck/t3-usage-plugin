const counters=['tokens','outputTokens','costUsd']
const timing=['startedAt','firstContentTokenAt','completedAt','toolPauseMs','toolPauseUnknown','chunks','streaming']
const validId=id=>Number.isFinite(id) || (typeof id==='string' && id.trim()!=='')

export function computeAttemptStreamMetrics(attempt={}) {
  const {startedAt,firstContentTokenAt,completedAt,outputTokens,chunks,streaming,
    toolPauseMs=0,toolPauseUnknown}=attempt
  const omitted=(reason,activeDurationMs=null,ttftMs=null)=>({outputTps:null,ttftMs,activeDurationMs,reason})
  if(streaming===false) return omitted('batch')
  if(!Number.isFinite(chunks) || chunks<=1) return omitted('single-fragment')
  if(!Number.isFinite(startedAt) || !Number.isFinite(completedAt)) return omitted('missing-timestamps')
  const elapsed=completedAt-startedAt
  if(!elapsed) return omitted('zero-duration',0)
  if(elapsed<0 || (Number.isFinite(firstContentTokenAt) && (firstContentTokenAt<startedAt || firstContentTokenAt>completedAt)))
    return omitted('clock-skew')
  if(!Number.isFinite(outputTokens) || outputTokens<=0) return omitted('single-fragment')
  const ttftMs=Number.isFinite(firstContentTokenAt)?firstContentTokenAt-startedAt:null
  // Pauses affect throughput only. The first content time is independently measured.
  if(toolPauseUnknown || !Number.isFinite(toolPauseMs)) return omitted('missing-timestamps',null,ttftMs)
  if(toolPauseMs<0) return omitted('clock-skew')
  const activeDurationMs=elapsed-toolPauseMs
  if(activeDurationMs<=0) return omitted('zero-duration',0)
  return {outputTps:outputTokens/(activeDurationMs/1000),ttftMs,activeDurationMs,
    reason:ttftMs===null?'missing-timestamps':'ok'}
}

function addEvent(run,event) {
  if(validId(event.parentRunId)) {
    if(run.parentRunId!=null && run.parentRunId!==event.parentRunId) run.conflictingParent=true
    run.parentRunId=event.parentRunId
  }
  for(const key of ['model','role','includesChildren','incompleteChildren'])
    if(event[key]!=null) run[key]=event[key]

  // A retry can name its replacement or just close the previous attempt.
  const retry=event.kind==='retry'
  const closesAttempt=retry && run.current && (event.attemptId==null || event.attemptId===run.current.attemptId)
  if(retry && run.current) {
    run.current.superseded=true
  }
  const id=event.attemptId ?? run.currentId ?? Symbol()
  let attempt=run.byId.get(id)
  if(!attempt) {
    attempt={attemptId:event.attemptId??null,tokens:0,outputTokens:0,costUsd:0}
    if(run.current?.status==='failed') run.current.superseded=true
    run.byId.set(id,attempt)
    run.attempts.push(attempt)
    run.current=attempt
    run.currentId=id
  }
  for(const key of [...timing,'status','billed','model'])
    if(event[key]!=null) attempt[key]=event[key]
  if(event.kind==='cancel') attempt.status='cancelled'
  for(const key of counters) {
    const value=event[key]
    if(!Number.isFinite(value) || value<0) continue
    // Totals already cover preceding deltas. Late lower counters cannot undo spend.
    attempt[key]=event.kind==='delta'?attempt[key]+value:Math.max(attempt[key],value)
  }
  if(closesAttempt) {
    run.current=null
    run.currentId=null
  }
}

function summarize(run,uncertain) {
  let tokens=0,cost=0
  for(const attempt of run.attempts) {
    const paid=attempt.billed ?? (attempt.costUsd>0)
    attempt.counted=!attempt.superseded || paid || attempt.status==='cancelled'
    attempt.metrics=computeAttemptStreamMetrics(attempt)
    if(attempt.counted) {
      tokens+=attempt.tokens
      cost+=attempt.costUsd
    }
  }
  const sum=key=>run.children.reduce((total,node)=>total+node[key],0)
  const childTokens=sum('totalTokens'),childCost=sum('totalCostUsd')
  const residual=run.includesChildren?Math.max(0,tokens-childTokens):tokens
  const residualCost=run.includesChildren?Math.max(0,cost-childCost):cost
  const ambiguous=run.includesChildren && (uncertain || run.incompleteChildren || !run.children.length)
  run.ownTokens=ambiguous?0:residual
  run.ownCostUsd=ambiguous?0:residualCost
  run.totalTokens=childTokens+residual
  run.totalCostUsd=childCost+residualCost
  run.unknownShareTokens=sum('unknownShareTokens')+(ambiguous?residual:0)
  run.unknownShareCostUsd=sum('unknownShareCostUsd')+(ambiguous?residualCost:0)
  run.coverage=run.totalTokens?1-run.unknownShareTokens/run.totalTokens:0
}

// Events are in source order. Resolve edges only after all runs are known.
export function buildRunTree(events=[]) {
  const seen=new Set(),runs=new Map(),roots=[],orphans=[]
  for(const event of events) {
    if(!event || !['delta','total','retry','cancel'].includes(event.kind)) continue
    if(validId(event.eventId)) {
      if(seen.has(event.eventId)) continue
      seen.add(event.eventId)
    }
    const id=validId(event.runId)?event.runId:Symbol()
    if(!runs.has(id)) runs.set(id,{runId:event.runId??null,parentRunId:null,attempts:[],byId:new Map(),children:[]})
    addEvent(runs.get(id),event)
  }
  for(const run of runs.values()) {
    delete run.byId
    delete run.current
    delete run.currentId
    const parent=runs.get(run.parentRunId)
    if(!validId(run.runId) || run.conflictingParent || (!parent && (run.parentRunId!=null || ['subagent','child'].includes(run.role))))
      orphans.push(run)
    else if(parent) parent.children.push(run)
    else roots.push(run)
  }
  // Traverse iteratively. A component unreachable from any root has a parent cycle.
  const order=[...roots,...orphans]
  for(const node of order) {
    runs.delete(node.runId)
    for(const child of node.children) order.push(child)
  }
  for(const node of runs.values()) {
    if(!validId(node.runId)) continue
    node.children=[]
    orphans.push(node)
    order.push(node)
  }
  for(const node of order.reverse()) summarize(node,orphans.length>0)

  // Unlinked spend can overlap inclusive counters. Report the known lower bound.
  const sum=(nodes,key)=>nodes.reduce((total,node)=>total+node[key],0)
  const residual=sum(roots,'unknownShareTokens'),residualCost=sum(roots,'unknownShareCostUsd')
  const unknownShareTokens=Math.max(residual,sum(orphans,'totalTokens'))
  const unknownShareCostUsd=Math.max(residualCost,sum(orphans,'totalCostUsd'))
  const known=sum(roots,'totalTokens')-residual
  const totalTokens=known+unknownShareTokens
  const totalCostUsd=sum(roots,'totalCostUsd')-residualCost+unknownShareCostUsd
  return {roots,orphans,totalTokens,totalCostUsd,unknownShareTokens,unknownShareCostUsd,
    coverage:totalTokens?known/totalTokens:0}
}
