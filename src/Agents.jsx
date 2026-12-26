import React from 'react'
import {Bot,Waypoints} from 'lucide-react'
import {buildRunTree,computeAttemptStreamMetrics} from './runs.js'
import {pct} from './format.js'
import {label} from './Overview.jsx'

function exampleEvents(agents) {
  return agents.map(([role,model,input,output,status],i)=>({
    kind:'total',runId:i,parentRunId:i?0:null,role,model,status,
    tokens:input+output,outputTokens:output
  }))
}

function Attempt({attempt,index,lang}) {
  const {outputTps,ttftMs}=attempt.metrics??computeAttemptStreamMetrics(attempt)
  return <div className="tm-tools">
    <small>{label(lang,'attempt','Attempt')} {index+1}
      {attempt.status&&' · '+attempt.status}
      {!attempt.counted&&' · '+label(lang,'excluded','Excluded from totals')}</small>
    <span className="tm-tps" title={label(lang,'outputTps','Output tokens/s')}>
      TPS {outputTps===null?'—':outputTps.toLocaleString(lang,{maximumFractionDigits:2})}</span>
    <span className="tm-ttft" title={label(lang,'ttft','Time to first token')}>
      TTFT {ttftMs===null?'—':ttftMs.toLocaleString(lang)+' ms'}</span>
  </div>
}

function Coverage({node,lang,amount}) {
  return <span className="tm-tag">
    {label(lang,'coverage','Coverage')} {node.totalTokens?pct(node.coverage*100):'—'}
    {' · '}{label(lang,'unknownShare','Unknown share')} {amount(node.unknownShareTokens,node.unknownShareCostUsd)}
  </span>
}

function RunList({nodes,lang,amount}) {
  return <ul className="tm-run-tree" style={{listStyle:'none'}}>
    {nodes.map((node,i)=>{
      const Icon=node.parentRunId==null?Waypoints:Bot
      return <li key={node.runId??'unknown-'+i} style={{marginBlock:10}}>
        <div className="tm-tools"><Icon size={15}/><strong>{node.role||(node.runId??label(lang,'unknown','Unknown'))}</strong>
          <small>{node.model}</small></div>
        <div className="tm-tools">
          <span>{label(lang,'ownTokens','Own tokens')} · {amount(node.ownTokens,node.ownCostUsd)}</span>
          <strong>{label(lang,'totalTokens','Total tokens')} · {amount(node.totalTokens,node.totalCostUsd)}</strong>
        </div>
        {(node.unknownShareTokens>0||node.unknownShareCostUsd>0)&&<Coverage {...{node,lang,amount}}/>}
        {node.attempts.map((attempt,index)=><Attempt key={index} {...{attempt,index,lang}}/>)}
        {!!node.children.length&&<RunList nodes={node.children} lang={lang} amount={amount}/>}
      </li>
    })}
  </ul>
}

export function Agents({agents=[],childrenCount,lang='en',demo,runEvents=[]}) {
  const supplied=Array.isArray(runEvents)&&runEvents.length>0
  const example=!supplied&&Array.isArray(agents)&&agents.length>0&&demo!==false
  const events=supplied?runEvents:example?exampleEvents(agents):[]
  const tree=buildRunTree(events)
  const local=(ru,en,zh)=>lang==='ru'?ru:lang==='zh'?zh:en
  const source=demo||example?label(lang,'demo','Demo'):label(lang,'liveSource','Live · T3')
  if(!tree.roots.length&&!tree.orphans.length) return <div className="tm-report">
    <div><strong>{local('Субагенты в текущем чате','Subagents in this chat','当前对话的子代理')} · {childrenCount??'—'}</strong>
      <span className="tm-tag">{source}</span></div>
    <p>{local('T3 не передаёт разбивку токенов по агентам в общей истории. Суммы доступны на вкладке «','T3 does not report tokens by agent in usage history. For totals, see “','T3 不提供各代理的令牌明细。总量请见“')}{label(lang,'tabHistory','History')}{local('».','”.','”。')}</p>
  </div>
  const priced=new Set(events.filter(e=>Number.isFinite(e?.costUsd)&&e.costUsd>=0).map(e=>e.runId))
  const partial=events.some(e=>e?.tokens>0&&!priced.has(e.runId))
  const amount=(n,c)=>n.toLocaleString(lang)+' · '+(!priced.size||partial&&!c?'—':
    (partial?'~$':'$')+c.toLocaleString(lang,{minimumFractionDigits:2,maximumFractionDigits:6}))
  return <div className="tm-report">
    <div><strong>{local('Токены текущей сессии','Session tokens','会话令牌')} · {amount(tree.totalTokens,tree.totalCostUsd)}</strong>
      <span className="tm-tag">{source}</span></div>
    <Coverage node={tree} lang={lang} amount={amount}/>
    {!!tree.roots.length&&<RunList nodes={tree.roots} lang={lang} amount={amount}/>}
    {!!tree.orphans.length&&<>
      <p>{label(lang,'unlinkedRuns','Unlinked runs may overlap totals.')}</p>
      <RunList nodes={tree.orphans} lang={lang} amount={amount}/>
    </>}
  </div>
}
