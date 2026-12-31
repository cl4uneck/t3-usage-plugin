import React from 'react'
import {Bot,Waypoints} from 'lucide-react'
import {buildRunTree,buildLineageTree,computeAttemptStreamMetrics} from './runs.js'
import {pct} from './format.js'
import {label} from './Overview.jsx'
import {ProviderIcon} from './ProviderIcon.jsx'
import {driverName} from './model.js'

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

function formatElapsed(ms,lang) {
  if(ms===null) return ''
  const seconds=Math.floor(ms/1000),minutes=Math.floor(seconds/60),hours=Math.floor(minutes/60)
  if(seconds<1) return lang==='ru'?'<1 мин':lang==='zh'?'<1分':'<1m'
  if(minutes<1) return lang==='ru'?seconds+' с':lang==='zh'?seconds+'秒':seconds+'s'
  if(hours<1) return lang==='ru'?minutes+' мин':lang==='zh'?minutes+'分':minutes+'m'
  const rest=minutes%60
  return lang==='ru'?hours+' ч'+(rest?' '+rest+' мин':''):lang==='zh'?hours+'小时'+(rest?rest+'分':''):hours+'h'+(rest?' '+rest+'m':'')
}
const statusLabels={running:['Работает','Running','运行中'],waiting:['Ожидает','Waiting','等待中'],pending:['Запуск','Pending','启动中'],completed:['Готово','Done','已完成'],failed:['Ошибка','Failed','失败'],cancelled:['Отменён','Cancelled','已取消']}
function LineageList({nodes,lang,local}) {
  return <ul className="tm-run-tree tm-lineage-tree">{nodes.map(node=><li key={node.id}>
    <div className="tm-lineage-row">{node.driver?<ProviderIcon driver={node.driver} size={14}/>:<Bot size={15}/>}
      <span className={'tm-status-dot '+node.status} aria-hidden="true"/>
      <strong className="tm-lineage-title" title={node.title||node.id}>{node.title||node.id}</strong>
      {node.elapsedMs!==null&&<small className="tm-lineage-time">{formatElapsed(node.elapsedMs,lang)}</small>}</div>
    <div className="tm-lineage-meta">{[local(...statusLabels[node.status]),node.model,node.driver&&driverName(node.driver),
      Number.isFinite(node.tokens)&&node.tokens>0?node.tokens.toLocaleString(lang)+' '+local('токенов','tokens','令牌'):null].filter(Boolean).join(' · ')}</div>
    {node.status==='failed'&&node.error&&<div className="tm-lineage-error">{String(node.error).split(/\r?\n/)[0].slice(0,160)}</div>}
    {!!node.children.length&&<LineageList nodes={node.children} {...{lang,local}}/>}
  </li>)}</ul>
}
function Lineage({lineage,lang,local,source}) {
  const counts=[[lineage.active,local('активно','active','运行')],[lineage.completed,local('готово','done','完成')],
    [lineage.failed,local('ошибка','failed','失败')],[lineage.cancelled,local('отменено','cancelled','取消')]]
  return <div className="tm-report"><div><strong>{local('Субагенты в текущем чате','Subagents in this chat','当前对话的子代理')} · {lineage.total}</strong> <span className="tm-tag">{source}</span></div>
    <div className="tm-lineage-summary"><span>{counts.filter(([n])=>n>0).map(([n,name])=>n+' '+name).join(' · ')}
      {lineage.totalElapsedMs!==null&&' · '+formatElapsed(lineage.totalElapsedMs,lang)}
      {lineage.totalTokens!==null&&' · '+lineage.totalTokens.toLocaleString(lang)+' '+local('токенов','tokens','令牌')}</span>
      {lineage.models.map((m,i)=><span className="tm-tag" key={i}>{m.model} ×{m.count}</span>)}</div>
    <LineageList nodes={lineage.roots} {...{lang,local}}/>
    {lineage.totalTokens===null&&<p>{local('T3 Lineage передаёт статус, модель и длительность субагентов. Общая история токенов и стоимости — на вкладке «История».','T3 Lineage reports subagent status, model, and duration. Token and cost totals are available in History.','T3 Lineage 提供子代理的状态、模型和耗时。令牌与费用总计请见“历史”。')}</p>}
  </div>
}

export function Agents({agents=[],lineageAgents=[],childrenCount,lang='en',demo,runEvents=[],now=Date.now()}) {
  const supplied=Array.isArray(runEvents)?runEvents:[]
  const suppliedTree=buildRunTree(supplied)
  const hasRuns=!!(suppliedTree.roots.length||suppliedTree.orphans.length)
  const example=!hasRuns&&Array.isArray(agents)&&agents.length>0&&demo!==false
  const events=hasRuns?supplied:example?exampleEvents(agents):[]
  const tree=hasRuns?suppliedTree:buildRunTree(events)
  const local=(ru,en,zh)=>lang==='ru'?ru:lang==='zh'?zh:en
  const source=demo||example?label(lang,'demo','Demo'):label(lang,'liveSource','Live · T3')
  if(!tree.roots.length&&!tree.orphans.length&&Array.isArray(lineageAgents)&&lineageAgents.length>0&&!example)
    return <Lineage lineage={buildLineageTree(lineageAgents,now)} {...{lang,local,source}}/>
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
