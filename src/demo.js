import {minute} from './model.js'
import {track} from './tracking.js'

export function demo(now,range) {
  function session(driver, instanceId, displayName, specs) {
    return {driver,instanceId,displayName,usageLimits:{checkedAt:new Date(now).toISOString(),windows:specs.map(([id,usedPercent,minutes])=>({
      id,usedPercent,kind:id.endsWith('5h')?'session':'weekly',resetsAt:new Date(now+minutes*minute).toISOString()
    }))}}
  }
  const providers=[
    session('codex','work','Primary',[['codex-5h',24,134],['codex-weekly',42,4400]]),
    session('codex','lab','Personal',[['codex-5h',59,94],['codex-weekly',36,6200]]),
    session('antigravity','agy','Studio',[['gemini-5h',16,192],['gemini-weekly',29,5880],['3p-5h',82,124],['3p-weekly',91,3180]])
  ]
  const offline=session('antigravity','reserve','Reserve',[['gemini-5h',100,45],['3p-5h',95,-5]])
  offline.usageLimits.checkedAt=new Date(now-20*minute).toISOString()
  const previous=track([], [offline],now-20*minute).cache
  const tracked=track(previous,[{driver:offline.driver,instanceId:offline.instanceId,displayName:offline.displayName,enabled:false},...providers],now).rows
  const points=range==='24h'?24:parseInt(range)
  const models=[['codex','GPT-6.3 Astra',0.53],['antigravity','Gemini 4',0.29],['antigravity','Claude Sonnet',0.12],['opencode','DeepSeek V4',0.06]]
  const buckets=Array.from({length:points},(_,i)=>models.map(([provider,model,share],j)=>{
    const at=new Date(now-(points-i-1)*(range==='24h'?60:1440)*minute)
    const volume=Math.round(share*(range==='24h'?85000:960000)*(1.03+0.45*Math.sin(i*.7+j)+0.3*Math.cos(i*2.2+j)+i/points*.54))
    return {provider,model,day:at.toISOString().slice(0,10),hourStart:range==='24h'?at.toISOString():null,
      uncachedInput:Math.round(volume*.29),output:Math.round(volume*.12),cacheRead:Math.round(volume*.56),
      cacheWrite:Math.round(volume*.03),costUsd:volume*.0000085}
  })).flat()
  return {providers,tracked,demoSamples,providerInstanceId:'work',environmentId:'demo',context:{usedTokens:168000,maxTokens:400000,usedPercentage:42},
    history:{status:'ready',summary:{buckets}},agents:[
      ['Lead','GPT-6.3 Astra',274100,32640,'In progress'],
      ['Research','Gemini 4',121900,14320,'Done'],
      ['Reviewer','Claude Sonnet',86440,11020,'In progress'],
      ['Worker','DeepSeek V4',48720,6210,'Done']
    ]}
}
export function demoSamples(w,now) {
  const rate={'3p-5h':.23,'3p-weekly':.006,'gemini-5h':.07,'codex-5h':.14}[w.key]??.003
  return [60,45,30,15,0].map(m=>({at:now-m*minute,used:w.used-m*rate,reset:w.reset}))
}

export function demoRunEvents(now) {
  return [
    {kind:'total',eventId:'event-root',runId:'run-root',attemptId:'attempt-root',role:'lead',model:'Example Large',tokens:1000,outputTokens:120,costUsd:0.012,includesChildren:true,startedAt:now-12000,firstContentTokenAt:now-11500,completedAt:now-2000,chunks:12,streaming:true},
    {kind:'total',eventId:'event-child-1',runId:'run-child-1',parentRunId:'run-root',attemptId:'attempt-child-1',role:'subagent',model:'Example Small',tokens:250,outputTokens:45,costUsd:0.002,startedAt:now-9000,firstContentTokenAt:now-8500,completedAt:now-4000,chunks:5,streaming:true},
    {kind:'total',eventId:'event-child-2',runId:'run-child-2',parentRunId:'run-root',attemptId:'attempt-child-2',role:'subagent',model:'Example Batch',tokens:150,outputTokens:30,costUsd:0.001,startedAt:now-8000,completedAt:now-3000,streaming:false}
  ]
}

export function demoHistoryBuckets(now) {
  const day=86400000
  return Array.from({length:30},(_,i)=>{
    const date=new Date(now-i*day).toISOString().slice(0,10)
    return {provider:i%2?'antigravity':'codex',model:i%2?'Example Small':'Example Large',day:date,
      uncachedInput:12000+i*200,cacheRead:8000+i*100,cacheWrite:500,output:3000+i*50,
      reasoningTokens:800+i*10,...(i%2?{costRate:2}:{costSource:'reported',costUsd:0.08+i*0.001})}
  })
}
