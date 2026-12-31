import React,{useState,useEffect,useLayoutEffect,useRef,useMemo} from 'react'
import {createPortal} from 'react-dom'
import {Activity,ChartNoAxesColumn,ChevronDown,FileText,GripHorizontal,Layers,Minus,Orbit,RefreshCw,Settings as Gear,Users,X} from 'lucide-react'
import {pct} from './format.js'
import {driverName,tone,clamp,formatAge,formatResetTime,providerBarItems,canonicalDriver,windowLabel} from './model.js'
import {tr} from './i18n.js'
import {useQuotas} from './useQuotas.js'
import {Filter,filterRows} from './Filter.jsx'
import {Overview,countdown,reliableEta} from './Overview.jsx'
import {Providers} from './Providers.jsx'
import {History,historyView,cost,rangeLabel} from './History.jsx'
import {estimateHistoryBytes,historyStorageKey,isForeverRetention} from './historyStore.js'
import {useStored} from './storage.js'
import {Agents} from './Agents.jsx'
import {Report} from './Report.jsx'
import {SecondaryWindow,openCompanionPopout} from './popout.jsx'
import {TABS,normalizeLayout,applyPreset,orderDepletionFirst,activeSubscriptions} from './grid.js'
import {createDiagnostics,recordDiagnostic,clearDiagnostics} from './diagnostics.js'
import {buildRunTree,buildLineageTree} from './runs.js'
import {ProviderIcon} from './ProviderIcon.jsx'
import {Settings,Visibility} from './Settings.jsx'
import {DEFAULT_PREFS} from './host'
import {TabBoundary} from './TabBoundary.jsx'
import {APP_VERSION} from './version.js'

const tabs={
  overview:[Layers,'tabOverview','quotas'],accounts:[Orbit,'tabAccounts','providers'],
  history:[ChartNoAxesColumn,'tabHistory','usage'],agents:[Users,'tabAgents','agents'],report:[FileText,'tabReport']
}
const toggle=(values,key)=>values.includes(key)?values.filter(value=>value!==key):[...values,key]
const noop=()=>{}
const viewport=()=>({width:window.innerWidth,height:window.innerHeight})
const editorSelector='[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"],textarea'
const hostEditor=element=>element?.isConnected&&element.matches(editorSelector)&&
  !element.closest('.tm-shell,[inert],[hidden]')&&!element.disabled&&!element.readOnly&&
  element.getClientRects().length>0&&getComputedStyle(element).visibility==='visible'

function findEditor(previous) {
  if(hostEditor(previous))return previous
  const editors=[...document.querySelectorAll(editorSelector)].filter(hostEditor)
  return editors.find(el=>el.closest('[data-chat-composer-stack]'))??editors[0]
}

export function safeTop(inHost) {
  const bottom=document.querySelector('[data-chat-header]')?.getBoundingClientRect().bottom
  if(Number.isFinite(bottom)&&bottom>0)return Math.ceil(bottom)+6
  const probe=document.createElement('div')
  probe.style.cssText='position:fixed;visibility:hidden;pointer-events:none;height:var(--workspace-topbar-height);width:0;padding:0;border:0'
  document.documentElement.appendChild(probe)
  const value=probe.getBoundingClientRect().height
  probe.remove()
  return Number.isFinite(value)&&value>0?Math.ceil(value)+6:inHost?58:6
}

function constrain({x,y},{width,height},element,minY) {
  const rect=element.getBoundingClientRect()
  const limit=Math.max(0,(width-rect.width)/2-8)
  return {x:Math.min(limit,Math.max(-limit,x)),y:Math.max(minY,Math.min(y,Math.max(minY,Math.min(minY+140,height-rect.height-16))))}
}

function outOfFlow(control,header) {
  if(!header.contains(control)||control.closest('[data-workspace-titlebar-controls]'))return true
  for(let node=control;node&&node!==header;node=node.parentElement)
    if(['fixed','absolute'].includes(getComputedStyle(node).position))return true
  return false
}

function usePlacement(shell,position,setPrefs,dragMode,inHost) {
  const [screen,resize]=useState(()=>typeof window==='undefined'?{width:1024,height:768}:viewport())
  const [draft,move]=useState(null)
  const [minY,setMinY]=useState(()=>safeTop(inHost))
  const [dock,setDock]=useState(null)
  const [dockWidth,setDockWidth]=useState(0)
  const docking=inHost&&!position&&!dragMode
  const origin=useRef(null)
  useLayoutEffect(()=>{
    let header=null,slot=null,fallback=null,controls=[]
    const update=()=>{
      resize(viewport())
      setMinY(safeTop(inHost))
      if(!slot)return
      // Titlebar controls can be fixed to the workspace root or absolute in the chat column.
      const rect=header.getBoundingClientRect()
      const right=rect.right-parseFloat(getComputedStyle(header).paddingRight)
      const inset=controls.reduce((space,control)=>{
        const nodes=control.matches('[data-workspace-titlebar-controls]')
          ?[control,...control.querySelectorAll('button,[role=button],a,[tabindex]')]:[control]
        return nodes.reduce((value,node)=>{
          const box=node.getBoundingClientRect(),style=getComputedStyle(node)
          return box.width>0&&box.height>0&&style.visibility==='visible'&&style.display!=='none'&&
            box.bottom>rect.top&&box.top<rect.bottom&&box.right>rect.left&&
            box.left>=rect.left+rect.width*0.45?Math.max(value,right-box.left+8):value
        },space)
      },0)
      slot.style.setProperty('--tm-controls-inset',Math.ceil(inset)+'px')
      setDockWidth(slot.clientWidth)
    }
    const observer=typeof ResizeObserver!=='undefined'?new ResizeObserver(update):null
    const bind=()=>{
      observer?.disconnect()
      slot?.style.removeProperty('--tm-controls-inset')
      header=document.querySelector('[data-chat-header]')
      const rect=header?.getBoundingClientRect()
      const candidates=[]
      if(docking&&header){
        const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_ELEMENT,{acceptNode:node=>
          node.matches('.t3-monitor,[data-usage-monitor-slot],.tm-header-dock,[data-chat-messages],[data-chat-composer-stack],[role="log"]')
            ?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT})
        while(walker.nextNode())if(walker.currentNode.matches('[data-workspace-titlebar-controls],button,[role=button]'))candidates.push(walker.currentNode)
      }
      controls=candidates.filter(control=>{
        if(control.closest('.t3-monitor,[data-usage-monitor-slot],.tm-header-dock,[data-chat-messages],[data-chat-composer-stack],[role="log"]'))return false
        if(control.matches('[data-workspace-titlebar-controls]'))return true
        const box=control.getBoundingClientRect()
        return box.width>0&&box.height>0&&box.bottom>rect.top&&box.top<rect.bottom&&
          box.left>=rect.left+rect.width*0.45&&outOfFlow(control,header)
      })
      slot=docking&&header?header.querySelector('[data-usage-monitor-slot]'):null
      if(slot||fallback?.parentElement!==header){
        fallback?.remove()
        fallback=null
      }
      if(docking&&header&&!slot){
        if(!fallback){
          fallback=document.createElement('div')
          fallback.className='tm-header-dock'
          header.appendChild(fallback)
        }
        slot=fallback
      }
      setDock(slot)
      if(observer)for(const node of [header,slot,...controls].filter(Boolean)){
        try{observer.observe(node,{box:'border-box'})}catch{observer.observe(node)}
      }
      update()
    }
    window.addEventListener('resize',bind)
    // Avoid rescanning the workspace on every streaming message or monitor update.
    const attributes=['data-chat-header','data-usage-monitor-slot','data-workspace-titlebar-controls']
    const markers=attributes.map(key=>'['+key+']').join(',')
    const relevant=node=>{
      if(node.nodeType!==1)return false
      if(node.matches(markers)||node.querySelector(markers))return true
      if(node.closest?.('.t3-monitor,[data-usage-monitor-slot],.tm-header-dock,[data-chat-messages],[data-chat-composer-stack],[role=log]'))return false
      const check=control=>{
        if(!control.matches('button,[role=button]')||!header)return false
        const rect=header.getBoundingClientRect(),box=control.getBoundingClientRect()
        return box.width>0&&box.height>0&&box.bottom>rect.top&&box.top<rect.bottom&&box.left>=rect.left+rect.width*0.45&&
          outOfFlow(control,header)
      }
      if(check(node))return true
      const walker=document.createTreeWalker(node,NodeFilter.SHOW_ELEMENT,{acceptNode:child=>
        child.matches('.t3-monitor,[data-usage-monitor-slot],.tm-header-dock,[data-chat-messages],[data-chat-composer-stack],[role="log"]')
          ?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT})
      while(walker.nextNode())if(check(walker.currentNode))return true
      return false
    }
    const mutations=typeof MutationObserver!=='undefined'?new MutationObserver(records=>{
      if((slot&&!slot.isConnected)||records.some(record=>{
        if(record.target.closest?.('[data-chat-messages],[data-chat-composer-stack],[role=log]'))return false
        return record.type==='attributes'||[...record.addedNodes,...record.removedNodes].some(relevant)
      }))bind()
    }):null
    mutations?.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:attributes})
    bind()
    return ()=>{
      window.removeEventListener('resize',bind)
      observer?.disconnect()
      mutations?.disconnect()
      slot?.style.removeProperty('--tm-controls-inset')
      fallback?.remove()
    }
  },[inHost,docking])
  useLayoutEffect(()=>{
    const element=shell.current
    const place=()=>{
      const {x,y}=constrain(draft??position??{x:0,y:minY},screen,element,minY)
      element.style.setProperty('--tm-x',x+'px')
      element.style.setProperty('--tm-y',y+'px')
    }
    place()
    if(typeof ResizeObserver==='undefined')return
    const observer=new ResizeObserver(place)
    observer.observe(element)
    return ()=>observer.disconnect()
  },[screen,draft,position,shell,minY])
  useLayoutEffect(()=>{
    if(!dragMode){origin.current=null;move(null)}
  },[dragMode])
  function offset(e) {
    const {dx,dy}=origin.current
    return constrain({x:e.clientX-dx,y:e.clientY-dy},screen,shell.current,minY)
  }
  const handlers={
    onPointerDown(e) {
      if(!e.isPrimary||e.button!==0||e.target.closest('button'))return
      const rect=shell.current.getBoundingClientRect()
      origin.current={id:e.pointerId,dx:e.clientX-rect.left-rect.width/2+screen.width/2,dy:e.clientY-rect.top}
      e.currentTarget.setPointerCapture(e.pointerId)
    },
    onPointerMove(e){if(origin.current?.id===e.pointerId)move(offset(e))},
    onPointerUp(e){
      if(origin.current?.id!==e.pointerId)return
      setPrefs({position:offset(e)})
      origin.current=null
      move(null)
    },
    onLostPointerCapture(){origin.current=null;move(null)}
  }
  const available=docking&&dockWidth>0?Math.min(screen.width,dockWidth):screen.width
  return {handlers,dock:docking?dock:null,dockWidth,maxVisible:available<=200?1:available<=420?2:available<=580?3:4}
}

function Bar({rows,items,maxVisible,now,lang,colorThresholds,context,tokenTitle,compact,dragMode,openBtnRef,show,updates}) {
  const t=tr(lang)
  const overflow=items.length-maxVisible
  function tooltip(item) {
    const names=rows.filter(r=>r.driver===item.driver).map(r=>r.name)
    const tipWindows=item.windows.length?item.windows:item.staleFallback?.weekly?[item.staleFallback.weekly]:[]
    return [item.name+' · '+names.join(', '),...tipWindows.map(w=>
      w.accountName+' · '+w.group+' · '+w.shortLabel+' · '+t.remaining+' '+pct(w.remaining)+' · '+t.used+' '+pct(w.used)+
      '\n'+t.resetAt+': '+(Number.isFinite(w.reset)?formatResetTime(w.reset,lang,now)+' ('+countdown(w.reset-now,lang)+')':lang==='ru'?'Неизвестно':lang==='zh'?'未知':'Unknown')
    ),item.stale?t.statusStale+' · '+formatAge(Number.isFinite(item.checked)?now-item.checked:null,lang):'',item.incompleteWeekly?t.missingWeekly:''].filter(Boolean).join('\n')
  }
  return <div hidden={!compact} className={compact?'tm-pill tm-bar':undefined} onClick={compact&&!dragMode?show:undefined}>
    {items.slice(0,maxVisible).map(item=><button className="tm-chip" key={item.driver} title={tooltip(item)}
      aria-label={tooltip(item)} onClick={e=>{e.stopPropagation();if(!dragMode)show()}}>
      <ProviderIcon driver={item.driver} size={14}/>
      {item.stale&&item.staleFallback?.weekly?<>
        {item.staleFallback.unknownShort&&<strong className="stale">?{item.staleFallback.unknownShort}</strong>}
        <strong className={item.staleFallback.unknownShort?tone(item.staleFallback.weekly.remaining,colorThresholds):'stale'}>{item.staleFallback.weekly.shortLabel} {pct(item.staleFallback.weekly.value)}</strong>
      </>:item.stale?<span className="tm-stale-badge">{t.statusStale} {Number.isFinite(item.checked)&&formatAge(now-item.checked,lang)}</span>
        :<>{item.unknownShort&&<strong className="stale">?{item.unknownShort}</strong>}{item.windows.map(w=><strong key={w.key} className={tone(w.remaining,colorThresholds)}>{w.shortLabel} {pct(w.value)}</strong>)}</>}
      {item.incompleteWeekly&&!item.staleFallback?.weekly&&<span className="tm-missing-week" title={t.missingWeekly}>7d ?</span>}
    </button>)}
    {!items.length&&<button className="tm-chip" onClick={e=>{e.stopPropagation();if(!dragMode)show()}}><Activity size={14}/>{t.tabs.quotas}</button>}
    {overflow>0&&<button className="tm-more" aria-label={t.tabs.providers+' +'+overflow} onClick={e=>{e.stopPropagation();if(!dragMode)show()}}>+{overflow}</button>}
    {context!==null&&<span className="tm-context" title={tokenTitle}>{t.context} {pct(context)}</span>}
    {updates.map(({id,label,title,dismiss})=><div className="tm-update" key={id}>
      <button className="tm-update-btn" title={title+' — '+t.settings}
        onClick={e=>{e.stopPropagation();if(!dragMode)show(true)}}>{label}</button>
      <button className="tm-update-dismiss" aria-label={t.dismiss+' '+label} title={t.dismiss}
        onClick={e=>{e.stopPropagation();dismiss()}}>×</button>
    </div>)}
    <button ref={openBtnRef} aria-label={t.open} title={t.open} onClick={e=>{e.stopPropagation();if(!dragMode)show()}}><ChevronDown size={16}/></button>
  </div>
}

function Depletion({rows,now,lang}) {
  const t=tr(lang)
  const candidates=rows.flatMap(row=>row.groups.flatMap(group=>group.windows.map(win=>{
    const eta=group.incompleteWeekly?null:reliableEta(win)
    const reset=!win.stale&&Number.isFinite(win.reset)&&win.reset>now?win.reset-now:Infinity
    return {row,win,eta,reset}
  })))
  const next=candidates.filter(w=>w.eta!==null&&w.eta<w.reset).sort((a,b)=>a.eta-b.eta)[0]
  const first=next??candidates.filter(w=>Number.isFinite(w.reset)).sort((a,b)=>a.reset-b.reset)[0]
  if(!first)return <><strong>{t.tabOverview}</strong><p>{t.unreliableEta}</p></>
  const {row,win}=first
  const label=lang==='ru'?'До исчерпания':lang==='zh'?'预计耗尽':'Time to depletion'
  return <>
    <strong>{next?label:t.resetAt} · {next?.eta===0?'0 min':countdown(next?.eta??first.reset,lang)}</strong>
    <p>{row.name} · {windowLabel(win,lang)}{row.partialCoverage&&' · '+t.partialCoverage}</p>
  </>
}

function Dashboard({layout,rows,now,lang,overview,context,tokenSummary,runEvents,childrenCount,lineageAgents,historyProps,setTab}) {
  const t=tr(lang)
  const ordered=useMemo(()=>orderDepletionFirst(rows),[rows])
  const widgets=layout.filter(item=>item.visible)
  function render(id) {
    switch(id) {
      case 'depletion':return <Depletion rows={ordered} {...{now,lang}}/>
      case 'quotas':return <Overview rows={ordered} {...{now,lang,...overview}}/>
      case 'context':return <><strong>{t.context} · {context===null?'—':pct(context)}</strong><p>{tokenSummary}</p></>
      case 'accounts':return <>
        <button onClick={()=>setTab('accounts')}><strong>{t.tabAccounts} · {ordered.length}</strong></button>
        <p>{ordered.map(row=>row.name).join(' · ')||t.noData}</p>
      </>
      case 'history-summary':{
        const {history,historyStore,range}=historyProps
        const {totals,series}=historyView(history,historyStore,historyProps)
        return <><button onClick={()=>setTab('history')}><strong>{t.tabHistory} · {rangeLabel(lang,range)}</strong></button>
          <p>{series.length?totals.tokens.toLocaleString(lang)+' · '+cost(totals):t.noData}</p></>
      }
      case 'agents-summary':{
        const tree=buildRunTree(runEvents??[])
        if(!tree.roots.length&&!tree.orphans.length) {
          const lineage=buildLineageTree(lineageAgents??[],now)
          if(lineage.total>0) {
            const words=lang==='ru'?['активно','готово']:lang==='zh'?['运行','完成']:['active','done']
            const models=lineage.models.slice(0,2).map(m=>m.model).join(', ')
            return <><button onClick={()=>setTab('agents')}><strong>{t.tabAgents} · {lineage.total}</strong></button>
              <p>{[lineage.active+' '+words[0],lineage.completed+' '+words[1],models].filter(Boolean).join(' · ')}</p></>
          }
        }
        return <><button onClick={()=>setTab('agents')}><strong>{t.tabAgents} · {childrenCount??tree.roots.length}</strong></button>
          <p>{tree.roots.length||tree.orphans.length?t.totalTokens+' · '+tree.totalTokens.toLocaleString(lang):t.noData}</p></>
      }
    }
  }
  return <div className="tm-widget-grid">
    {widgets.map(({id,size})=><div key={id} data-widget={id} className={'tm-widget-card '+size}
      style={id==='quotas'?{display:'grid',gap:10,containerType:'inline-size',padding:0,border:0,background:'none'}:undefined}>
      {render(id)}
    </div>)}
    {!widgets.length&&<p>{t.noData} · {t.settings} → {t.gridPreset}</p>}
  </div>
}

function PanelSettings({prefs,setPrefs,layout,historyStore,environmentId,...props}) {
  const stored=useStored(historyStorageKey(environmentId),null)
  const journal=historyStore??stored
  const historyStorageStats=useMemo(()=>{
    if(!journal)return {bytes:0,entries:0}
    try { return estimateHistoryBytes(journal) } catch { return null }
  },[journal])
  const historyRetention=isForeverRetention(prefs.historyRetentionDays)?'forever':prefs.historyRetentionDays+'d'
  const update=patch=>{
    if('historyRetention' in patch)return setPrefs({historyRetentionDays:patch.historyRetention==='forever'?null:parseInt(patch.historyRetention,10)})
    if('popoutEnabled' in patch){
      const {popoutEnabled,...rest}=patch
      return setPrefs({...rest,enableSecondaryWindow:popoutEnabled})
    }
    setPrefs(patch)
  }
  return <Settings {...props} historyStorageStats={historyStorageStats} prefs={{...prefs,historyRetention,popoutEnabled:prefs.enableSecondaryWindow}}
    setPrefs={update} layout={layout} onLayoutChange={items=>setPrefs({widgetLayout:items.map((item,order)=>({...item,order}))})}/>
}

export function Monitor({data,now,HistoryView=History,HistorySource,example=false,initialOpen=false,range='24h',setRange,used,setUsed,
  prefs=DEFAULT_PREFS,setPrefs=noop,lang='en',theme='dark',updateInfo=null,t3UpdateInfo=null,
  onRefresh,refreshing=false,canRefresh=!!onRefresh,refreshError,onRemoveAccount,storageHealth,onClearStorageHealth,
  activeAccountId=data.activeAccountId??data.providerInstanceId,runEvents=data.runEvents,historyStore,onRestoreJson,
  inHost=false,environmentId,useUsageView,currentVersion=APP_VERSION,capabilities=null}) {
  const [open,expand]=useState(initialOpen)
  const [settings,configure]=useState(false)
  const [dragMode,drag]=useState(false)
  const [tab,setTab]=useState('overview')
  const [selectedAccounts,setSelected]=useState([])
  const [popped,pop]=useState(false)
  const [target,setTarget]=useState(null)
  const [popoutError,setPopoutError]=useState(null)
  const [diagnostics,setDiagnostics]=useState(()=>createDiagnostics({appVersion:currentVersion,t3Version:capabilities?.runningT3Version}))
  useEffect(()=>{
    if(refreshError)setDiagnostics(log=>recordDiagnostic(log,{code:'REFRESH_FAILED',level:'warn'}))
  },[refreshError])
  useEffect(()=>{
    if(storageHealth?.corruptedKeys.length||storageHealth?.writeErrors)
      setDiagnostics(log=>recordDiagnostic(log,{code:'STORAGE_WARNING',level:'warn',
        meta:{corrupted:storageHealth.corruptedKeys.length,writeErrors:storageHealth.writeErrors}}))
  },[storageHealth])
  const [driver,choose]=useState('all')
  const [accountId,setAccount]=useState('all')
  const shell=useRef(null),lastTriggerRef=useRef(null),openBtnRef=useRef(null)
  const collapseButton=useRef(null),settingsBtnRef=useRef(null),dragBtnRef=useRef(null),doneBtnRef=useRef(null)
  const mergedPrefs={...DEFAULT_PREFS,...prefs}
  const {hiddenAccounts,hiddenGroups,hiddenDrivers,favoriteAccounts,colorThresholds,widgetLayout,gridPreset,enableSecondaryWindow}=mergedPrefs
  const layout=useMemo(()=>widgetLayout?normalizeLayout([...widgetLayout].sort((a,b)=>a.order-b.order),gridPreset):applyPreset(gridPreset),
    [widgetLayout,gridPreset])
  const win03=mergedPrefs.companion.popoutMode==='win03'
  useEffect(()=>{
    pop(false)
    setPopoutError(null)
  },[enableSecondaryWindow,win03,mergedPrefs.companion.popoutUrl])
  function popoutFailed(error) {
    pop(false)
    setPopoutError(error)
    setDiagnostics(log=>recordDiagnostic(log,{code:error.reason,level:'warn',component:'popout'}))
  }
  function togglePopout() {
    setPopoutError(null)
    if(!win03)return pop(!popped)
    const result=openCompanionPopout(mergedPrefs.companion.popoutUrl)
    if(!result.ok)popoutFailed(result)
  }
  const isUsed=used??mergedPrefs.showUsed
  const {handlers,dock,dockWidth,maxVisible}=usePlacement(shell,mergedPrefs.position,setPrefs,dragMode,!example&&inHost)
  const t=tr(lang)
  const local=(ru,en,zh)=>lang==='ru'?ru:lang==='zh'?zh:en
  const rows=useQuotas(data,now)
  const enabled=[...new Set(rows.map(r=>r.driver))]
  const available=filterRows(rows,{hiddenDrivers,hiddenAccounts,hiddenGroups})
  const drivers=[...new Set(available.map(r=>r.driver))]
  const tracked=data.tracked??[]
  const visibleTracked=filterRows(tracked,{hiddenDrivers})
  const current=available.find(r=>r.id===activeAccountId)
  const filter=drivers.includes(driver)||(driver==='current'&&current)?driver:'all'
  const active=filter==='current'?current.driver:filter
  const visible=filterRows(available,{driver:active})
  const multi=visible.length>1
  const account=visible.some(r=>r.id===accountId)||accountId==='favorites'||(accountId==='multiInstance'&&multi)?accountId:'all'
  const scope=filter==='current'?'current':['favorites','multiInstance'].includes(account)?account:'all'
  const selected=filterRows(visible,{scope,account:scope==='current'?current.id:scope==='all'?account:'all',favoriteAccounts,selectedAccounts})
  const ctx=data.context
  const usedTokens=ctx?.usedTokens??ctx?.tokensUsed, maxTokens=ctx?.maxTokens??ctx?.contextWindow??ctx?.totalTokens
  const validUsed=Number.isFinite(usedTokens)&&usedTokens>=0, validMax=Number.isFinite(maxTokens)&&maxTokens>0
  const context=Number.isFinite(ctx?.usedPercentage)?clamp(ctx.usedPercentage):validUsed&&validMax?clamp(usedTokens*100/maxTokens):null
  const tokenTitle=[validUsed?usedTokens:null,validMax?maxTokens:null].map(n=>n!==null?n.toLocaleString(lang):'\u2014').join(' / ')
  const compactTokens=new Intl.NumberFormat(lang,{notation:'compact',maximumFractionDigits:1})
  const tokenSummary=validUsed&&validMax?compactTokens.format(usedTokens)+' / '+compactTokens.format(maxTokens):null
  const restoreFocusOnClose=useRef(true)
  const lastEditor=useRef(null),returnToEditor=useRef(false)
  useEffect(()=>{
    if(!inHost)return
    const remember=()=>{if(hostEditor(document.activeElement))lastEditor.current=document.activeElement}
    remember()
    document.addEventListener('focusin',remember,true)
    return ()=>document.removeEventListener('focusin',remember,true)
  },[inHost])
  const close=(restoreFocus=true,escape=false)=>{
    restoreFocusOnClose.current=restoreFocus
    returnToEditor.current=escape&&inHost
    drag(false)
    configure(false)
    expand(false)
  }
  const updates=[]
  if(updateInfo) updates.push({id:'monitor',label:'↑ v'+updateInfo.version,title:t.updateAvailable+' · v'+updateInfo.version,
    dismiss:()=>setPrefs({dismissedUpdate:updateInfo.version})})
  if(t3UpdateInfo) updates.push({id:'t3',label:'T3 v'+t3UpdateInfo.running,title:t.t3Updated+' · v'+t3UpdateInfo.running,
    dismiss:()=>setPrefs({dismissedT3Update:t3UpdateInfo.running})})
  const show=(openSettings=false)=>{
    const focused=document.activeElement
    lastTriggerRef.current=openBtnRef.current?.closest('.tm-pill')?.contains(focused)?focused:null
    if(!popped) {
      choose('all')
      setAccount('all')
      setSelected([])
      setTab('overview')
    }
    configure(openSettings===true)
    drag(false)
    expand(true)
  }
  const view=dragMode?'drag':!open?'bar':settings?'settings':'panel'
  const previousView=useRef(view)
  useLayoutEffect(()=>{
    const from=previousView.current
    previousView.current=view
    if(from===view||(view==='bar'&&!restoreFocusOnClose.current))return
    function focusTarget() {
      let target
      if(view==='bar'){
        if(returnToEditor.current)target=findEditor(lastEditor.current)
        target??=from!=='drag'&&lastTriggerRef.current?.isConnected?lastTriggerRef.current:openBtnRef.current
      }
      else if(view==='drag')target=doneBtnRef.current
      else if(view==='settings')target=from==='drag'?dragBtnRef.current:settingsBtnRef.current
      else target=from==='bar'?collapseButton.current:settingsBtnRef.current
      target?.focus({preventScroll:true})
    }
    // Restore before paint, then account for the browser's pointerdown focus action.
    focusTarget()
    const frame=requestAnimationFrame(()=>{
      if(document.activeElement===document.body)focusTarget()
    })
    return ()=>cancelAnimationFrame(frame)
  },[view])
  useEffect(()=>{
    if(!open)return
    const escape=e=>{
      if(e.key!=='Escape'||e.defaultPrevented||e.isComposing||e.repeat||!(shell.current?.contains(e.target)||shell.current?.contains(document.activeElement)))return
      e.preventDefault()
      e.stopPropagation()
      if(dragMode)drag(false)
      else if(settings)configure(false)
      else close(true,true)
    }
    const outside=e=>{if(!shell.current?.contains(e.target))close(false)}
    document.addEventListener('keydown',escape)
    document.addEventListener('pointerdown',outside)
    return ()=>{
      document.removeEventListener('keydown',escape)
      document.removeEventListener('pointerdown',outside)
    }
  },[open,settings,dragMode])
  const compact=!open||dragMode
  const GearIcon=settings?X:Gear
  const detached=!win03&&enableSecondaryWindow&&popped
  const panelActive=!compact&&!settings
  const subscriptions=activeSubscriptions(layout,panelActive||detached?tab:null)
  const nav=<nav style={{flexWrap:'wrap'}}>{TABS.map(id=>{
    const [Icon,label,alias]=tabs[id]
    return <button key={id} data-tab={id} aria-label={t.tabs[alias]??t[label]} aria-pressed={tab===id}
      onClick={()=>setTab(id)}><Icon size={15}/>{t[label]}</button>
  })}</nav>
  const headerActions=<>
    {tab==='overview'&&onRefresh&&<button type="button" disabled={!canRefresh||refreshing} aria-busy={refreshing}
      title={refreshing?t.refreshing:t.refresh} aria-label={refreshing?t.refreshing:t.refresh} onClick={onRefresh}><RefreshCw size={16}/></button>}
  </>
  const togglePref=key=>id=>setPrefs({[key]:toggle(mergedPrefs[key],id)})
  function renderContent(snapshot={}) {
    const historyProps={history:data.history,historyStore,onRestoreJson,...snapshot,driver:active,range,lang,hiddenDrivers,now}
    const content=<main>
      {(tab==='overview'||tab==='history')&&<div className="tm-tools">
        <Filter label={t.provider} value={filter} options={[
          ['all',local('Все провайдеры','All providers','所有提供商')],
          ...(current?[['current',tab==='history'?local('Провайдер текущего чата','Chat provider','当前提供商'):local('Аккаунт текущего чата','Chat account','当前账户')]]:[]),
          ...drivers.map(d=>[d,driverName(d)])]} onChange={v=>{choose(v);setAccount('all');setSelected([])}}/>
        {tab==='overview'&&filter!=='current'&&<Filter label={t.account} value={account} onChange={setAccount}
          favoriteAccounts={favoriteAccounts} t={{favorites:t.favoritesOnly}}
          options={[['all',local('Все аккаунты','All accounts','所有账户')],...visible.map(r=>[r.id,r.name]),
            ...(multi?[['multiInstance',t.multiInstance]]:[])]}/>}
        {tab==='overview'&&<div className="tm-segment">{[t.remaining,t.used].map((name,i)=><button aria-pressed={isUsed===!!i} key={i}
          onClick={()=>setUsed?setUsed(!!i):setPrefs({showUsed:!!i})}>{name}</button>)}</div>}
        {tab==='overview'&&scope==='multiInstance'&&<Filter multiInstance label={t.multiInstance}
          options={visible.map(r=>[r.id,r.name])} selectedAccounts={selectedAccounts}
          onToggleSelectedAccount={id=>setSelected(previous=>toggle(previous,id))}/>}
      </div>}
      {tab==='overview'&&<>
        {refreshError&&<p role="alert">{local('Не удалось обновить данные','Refresh failed','刷新失败')}</p>}
        {!!enabled.length&&<Visibility drivers={[...new Set(enabled.map(canonicalDriver))]} prefs={mergedPrefs} {...{setPrefs,lang}}/>}
        <Dashboard rows={selected} {...{layout,now,lang,context,tokenSummary,historyProps,setTab}}
          runEvents={subscriptions.has('agents')?runEvents:undefined} childrenCount={data.childrenCount} lineageAgents={data.lineageAgents}
          overview={{used:isUsed,allHidden:rows.length>0&&available.length===0,colorThresholds,
            currentDriver:rows.find(r=>r.id===activeAccountId)?.driver,currentModel:data.model,compatibleModels:data.compatibleModels}}/>
      </>}
      {tab==='accounts'&&<Providers rows={visibleTracked} allHidden={tracked.length>0&&visibleTracked.length===0}
        {...{now,lang,activeAccountId,hiddenAccounts,hiddenGroups,favoriteAccounts,onRemoveAccount}}
        onToggleAccount={togglePref('hiddenAccounts')} onToggleGroup={togglePref('hiddenGroups')} onToggleFavorite={togglePref('favoriteAccounts')}/>}
      {tab==='history'&&<HistoryView {...historyProps} onRangeChange={setRange}/>}
      {tab==='agents'&&<Agents agents={data.agents} lineageAgents={data.lineageAgents} childrenCount={data.childrenCount} {...{lang,runEvents,now}} demo={example}/>}
      {tab==='report'&&<Report rows={available} {...historyProps} contextWindow={ctx} {...{diagnostics,colorThresholds}}
        onClearDiagnostics={()=>setDiagnostics(clearDiagnostics)}/>}
    </main>
    return <>{panelActive&&content}{detached&&target&&createPortal(content,target)}</>
  }
  const body=(panelActive||detached)&&<TabBoundary key={tab} name={t[tabs[tab][1]]} lang={lang}>
    {subscriptions.has('history')&&HistorySource
      ?<HistorySource {...{environmentId,useUsageView,range,now}} retentionDays={mergedPrefs.historyRetentionDays}>{renderContent}</HistorySource>
      :renderContent()}
  </TabBoundary>
  const docked=compact&&dock
  const shellClass='tm-shell tm-size-'+mergedPrefs.size+' tm-'+theme+(compact?' tm-compact':'')
  const shellStyle={'--tm-opacity':mergedPrefs.opacity/100}
  // Reserve the opener and overflow button, then fit updates, context and extra providers.
  const chipWidth=155,updateWidth=120,contextWidth=110
  const room=docked?dockWidth-70:Infinity
  const visibleUpdates=updates.slice(0,Math.max(0,Math.floor((room-chipWidth)/updateWidth)))
  const remaining=room-visibleUpdates.length*updateWidth
  const showContext=context!==null&&remaining>=chipWidth+contextWidth
  const capacity=Math.max(1,Math.floor((remaining-(showContext?contextWidth:0))/chipWidth))
  const bar=<Bar items={providerBarItems(available,hiddenDrivers,isUsed,lang,now)} rows={available}
    maxVisible={Math.min(maxVisible,capacity)} context={showContext?context:null} updates={visibleUpdates}
    {...{now,lang,isUsed,colorThresholds,tokenTitle,compact,dragMode,openBtnRef,show}}/>
  return <div ref={shell} lang={lang} className={shellClass} style={shellStyle}>
    {dragMode&&<div className="tm-drag-bar" data-drag-mode="true" {...handlers}>
      <GripHorizontal size={16}/>{local('Перетащи строку','Drag the bar','拖动栏')}
      <button onClick={()=>setPrefs({position:null})}>{t.resetPosition}</button>
      <button ref={doneBtnRef} onClick={()=>drag(false)}>{t.done}</button>
    </div>}
    {docked?createPortal(<div lang={lang} className={'t3-monitor tm-docked '+shellClass} style={shellStyle}>{bar}</div>,dock):bar}
    {(!compact||detached)&&<div hidden={compact} className={compact?undefined:'tm-panel'} role="region" aria-label={local('Монитор T3','T3 Monitor','T3 监视器')}>
      <div className="tm-top"><div className="tm-logo"><Activity size={21} strokeWidth={2.4}/></div>
        <h2>{settings?t.settings:'Usage Monitor'}</h2><span className="tm-tag">{example?t.demo:t.t3}</span>
        {!settings&&headerActions}
        {!settings&&(enableSecondaryWindow||win03)&&<button type="button" className="tm-popout" aria-label={t.openPopout}
          title={t.openPopout} aria-pressed={win03?undefined:popped} onClick={togglePopout}>↗</button>}
        <button ref={settingsBtnRef} aria-label={settings?t.close:t.settings} title={settings?t.close:t.settings} onClick={()=>configure(!settings)}><GearIcon size={17}/></button>
        <button ref={collapseButton} aria-label={t.collapse} title={t.collapse} onClick={()=>close()}><Minus size={18}/></button>
      </div>
      {!settings&&popoutError&&<div className="tm-popout-status" role="alert">
        {popoutError.reason==='POPOUT_BLOCKED'&&<strong>{popoutError.unconfirmed?t.popoutUnconfirmed:t.popoutBlocked}</strong>}
        {popoutError.fallbackToWin03&&<span>{t.win03Unavailable}</span>}
      </div>}
      {settings?<PanelSettings drivers={[...new Set([...enabled,...tracked.map(r=>r.driver),...hiddenDrivers].map(canonicalDriver))]}
        prefs={mergedPrefs} {...{setPrefs,lang,currentVersion,updates,dragBtnRef,layout,storageHealth,onClearStorageHealth,historyStore,environmentId}}
        builtForT3Version={capabilities?.builtForT3Version} onDrag={()=>drag(true)}/>:nav}
      {body}
      <footer><div><span className="tm-dot"/>{example?(data.demoLabel??t.demo):local('Данные T3','T3 data','T3 数据')}</div>
        <div title={tokenTitle}>{t.context} <i><b style={{width:(context??0)+'%'}}/></i>{tokenSummary?tokenSummary+' ('+(context===null?'—':pct(context))+')':context===null?'—':pct(context)}</div></footer>
    </div>}
    {!win03&&enableSecondaryWindow&&<SecondaryWindow enabled open={popped} theme={theme} bounds={{width:700,height:720}}
      onClose={()=>pop(false)} onError={popoutFailed}>
      <div lang={lang} className={'t3-monitor tm-size-'+mergedPrefs.size+' tm-'+theme}>
        <div className="tm-shell"><div className="tm-panel">
          <div className="tm-top"><h2>Usage Monitor</h2>{headerActions}</div>
          {nav}<div ref={setTarget}/>
        </div></div>
      </div>
    </SecondaryWindow>}
  </div>
}
