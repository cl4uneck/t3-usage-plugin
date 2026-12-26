import React,{useState,useEffect,useLayoutEffect,useRef} from 'react'
import {Activity,ChartNoAxesColumn,ChevronDown,GripHorizontal,Layers,Minus,Orbit,Settings as Gear,Users,X} from 'lucide-react'
import {pct} from './format.js'
import {driverName,tone,clamp,formatResetTime,providerBarItems,canonicalDriver} from './model.js'
import {tr} from './i18n.js'
import {useQuotas} from './useQuotas.js'
import {Filter} from './Filter.jsx'
import {Overview,countdown} from './Overview.jsx'
import {Providers} from './Providers.jsx'
import {History} from './History.jsx'
import {Agents} from './Agents.jsx'
import {ProviderIcon} from './ProviderIcon.jsx'
import {Settings,Visibility} from './Settings.jsx'
import {DEFAULT_PREFS} from './host'
import {TabBoundary} from './TabBoundary.jsx'

const tabs=[['quotas',Layers],['usage',ChartNoAxesColumn],['agents',Users],['providers',Orbit]]
const noop=()=>{}
const viewport=()=>({width:window.innerWidth,height:window.innerHeight})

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

function usePlacement(shell,position,setPrefs,dragMode,inHost) {
  const [screen,resize]=useState(()=>typeof window==='undefined'?{width:1024,height:768}:viewport())
  const [draft,move]=useState(null)
  const [minY,setMinY]=useState(()=>safeTop(inHost))
  const origin=useRef(null)
  useEffect(()=>{
    const update=()=>{resize(viewport());setMinY(safeTop(inHost))}
    window.addEventListener('resize',update)
    let header=null
    const observer=typeof ResizeObserver!=='undefined'?new ResizeObserver(update):null
    const bind=()=>{
      const next=document.querySelector('[data-chat-header]')
      if(next!==header){observer?.disconnect();header=next;if(header&&observer){try{observer.observe(header,{box:'border-box'})}catch{observer.observe(header)}}update()}
    }
    const mutations=typeof MutationObserver!=='undefined'?new MutationObserver(bind):null
    mutations?.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['data-chat-header']})
    bind()
    return ()=>{window.removeEventListener('resize',update);observer?.disconnect();mutations?.disconnect()}
  },[inHost])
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
  return {handlers,maxVisible:screen.width<=420?2:screen.width<=580?3:4}
}

function Bar({rows,items,maxVisible,now,lang,isUsed,context,tokenTitle,compact,dragMode,openBtnRef,show,updates}) {
  const t=tr(lang)
  const overflow=items.length-maxVisible
  function tooltip(item) {
    const names=rows.filter(r=>r.driver===item.driver).map(r=>r.name)
    return [item.name+' · '+names.join(', '),...item.windows.map(w=>
      w.accountName+' · '+w.group+' · '+w.shortLabel+' · '+t.remaining+' '+pct(w.remaining)+' · '+t.used+' '+pct(w.used)+
      '\n'+t.resetAt+': '+(Number.isFinite(w.reset)?formatResetTime(w.reset,lang,now)+' ('+countdown(w.reset-now,lang)+')':lang==='ru'?'Неизвестно':lang==='zh'?'未知':'Unknown')
    ),item.stale?t.noData:''].join('\n').trim()
  }
  return <div hidden={!compact} className={compact?'tm-pill tm-bar':undefined} onClick={compact&&!dragMode?show:undefined}>
    {items.slice(0,maxVisible).map(item=><button className="tm-chip" key={item.driver} title={tooltip(item)}
      aria-label={item.name+' · '+(isUsed?t.used:t.remaining)+' '+(item.windows.map(w=>w.shortLabel+' '+pct(w.value)).join(', ')||t.noData)} onClick={e=>{e.stopPropagation();if(!dragMode)show()}}>
      <ProviderIcon driver={item.driver} size={14}/>
      {item.stale||!item.windows.length?'—':item.windows.map(w=><strong key={w.key} className={tone(w.remaining)}>{w.shortLabel} {pct(w.value)}</strong>)}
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

export function Monitor({data,now,HistoryView=History,example=false,initialOpen=false,range,setRange,used,setUsed,
  prefs=DEFAULT_PREFS,setPrefs=noop,lang='en',theme='dark',updateInfo=null,t3UpdateInfo=null,
  inHost=false,environmentId,useUsageView,currentVersion='0.3.0',capabilities=null}) {
  const [open,expand]=useState(initialOpen)
  const [settings,configure]=useState(false)
  const [dragMode,drag]=useState(false)
  const [tab,setTab]=useState(0)
  const [driver,choose]=useState('all')
  const [accountId,setAccount]=useState('all')
  const shell=useRef(null),lastTriggerRef=useRef(null),openBtnRef=useRef(null)
  const collapseButton=useRef(null),settingsBtnRef=useRef(null),dragBtnRef=useRef(null),doneBtnRef=useRef(null)
  const mergedPrefs={...DEFAULT_PREFS,...prefs}
  const isUsed=used??mergedPrefs.showUsed
  const {handlers,maxVisible}=usePlacement(shell,mergedPrefs.position,setPrefs,dragMode,!example&&inHost)
  const t=tr(lang)
  const local=(ru,en,zh)=>lang==='ru'?ru:lang==='zh'?zh:en
  const rows=useQuotas(data,now)
  const enabled=[...new Set(rows.map(r=>r.driver))]
  const hiddenSet=new Set(mergedPrefs.hiddenDrivers.map(canonicalDriver))
  const available=rows.filter(r=>!hiddenSet.has(canonicalDriver(r.driver)))
  const drivers=enabled.filter(d=>!hiddenSet.has(canonicalDriver(d)))
  const tracked=data.tracked??[]
  const visibleTracked=tracked.filter(r=>!hiddenSet.has(canonicalDriver(r.driver)))
  const current=available.find(r=>r.id===data.providerInstanceId)
  const filter=drivers.includes(driver)||(driver==='current'&&current)?driver:'all'
  const active=filter==='current'?current.driver:filter
  const visible=available.filter(r=>active==='all'||r.driver===active)
  const account=visible.some(r=>r.id===accountId)?accountId:'all'
  const selected=visible.filter(r=>filter==='current'?r===current:account==='all'||r.id===account)
  const ctx=data.context
  const usedTokens=ctx?.usedTokens??ctx?.tokensUsed, maxTokens=ctx?.maxTokens??ctx?.contextWindow??ctx?.totalTokens
  const validUsed=Number.isFinite(usedTokens)&&usedTokens>=0, validMax=Number.isFinite(maxTokens)&&maxTokens>0
  const context=Number.isFinite(ctx?.usedPercentage)?clamp(ctx.usedPercentage):validUsed&&validMax?clamp(usedTokens*100/maxTokens):null
  const tokenTitle=[validUsed?usedTokens:null,validMax?maxTokens:null].map(n=>n!==null?n.toLocaleString(lang):'\u2014').join(' / ')
  const compactTokens=new Intl.NumberFormat(lang,{notation:'compact',maximumFractionDigits:1})
  const tokenSummary=validUsed&&validMax?compactTokens.format(usedTokens)+' / '+compactTokens.format(maxTokens):null
  const restoreFocusOnClose=useRef(true)
  const close=(restoreFocus=true)=>{
    restoreFocusOnClose.current=restoreFocus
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
    lastTriggerRef.current=focused?.closest('.tm-pill')&&shell.current.contains(focused)?focused:null
    choose('all')
    setAccount('all')
    setTab(0)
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
      if(view==='bar')target=from!=='drag'&&lastTriggerRef.current?.isConnected?lastTriggerRef.current:openBtnRef.current
      else if(view==='drag')target=doneBtnRef.current
      else if(view==='settings')target=from==='drag'?dragBtnRef.current:settingsBtnRef.current
      else target=from==='bar'?collapseButton.current:settingsBtnRef.current
      target?.focus({preventScroll:true})
    }
    // Restore before paint, then account for the browser's pointerdown focus action.
    focusTarget()
    const frame=requestAnimationFrame(()=>{
      if(!shell.current?.contains(document.activeElement))focusTarget()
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
      else close()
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
  return <div ref={shell} lang={lang} className={'tm-shell tm-size-'+mergedPrefs.size+' tm-'+theme+(compact?' tm-compact':'')}
    style={{'--tm-opacity':mergedPrefs.opacity/100}}>
    {dragMode&&<div className="tm-drag-bar" data-drag-mode="true" {...handlers}>
      <GripHorizontal size={16}/>{local('Перетащи строку','Drag the bar','拖动栏')}
      <button onClick={()=>setPrefs({position:null})}>{t.resetPosition}</button>
      <button ref={doneBtnRef} onClick={()=>drag(false)}>{t.done}</button>
    </div>}
    {/* Keep the original trigger mounted while the panel is open. */}
    <Bar items={providerBarItems(rows,mergedPrefs.hiddenDrivers,isUsed,lang)}
      {...{rows,maxVisible,now,lang,isUsed,context,tokenTitle,compact,dragMode,openBtnRef,show,updates}}/>
    {!compact&&<div className="tm-panel" role="region" aria-label={local('Монитор T3','T3 Monitor','T3 监视器')}>
      <div className="tm-top"><div className="tm-logo"><Activity size={21} strokeWidth={2.4}/></div>
        <h2>{settings?t.settings:'Usage Monitor'}</h2><span className="tm-tag">{example?t.demo:t.t3}</span>
        <button ref={settingsBtnRef} aria-label={settings?t.close:t.settings} title={settings?t.close:t.settings} onClick={()=>configure(!settings)}><GearIcon size={17}/></button>
        <button ref={collapseButton} aria-label={t.collapse} title={t.collapse} onClick={()=>close()}><Minus size={18}/></button>
      </div>
      {settings?<Settings drivers={[...new Set([...enabled,...(data.tracked??[]).map(r=>r.driver),...mergedPrefs.hiddenDrivers].map(canonicalDriver))]}
        prefs={mergedPrefs} {...{setPrefs,lang,currentVersion,updates,dragBtnRef}} builtForT3Version={capabilities?.builtForT3Version} onDrag={()=>drag(true)}/>:<>
        <nav>{tabs.map(([name,Icon],i)=><button key={name} aria-pressed={tab===i} onClick={()=>setTab(i)}><Icon size={15}/>{t.tabs[name]}</button>)}</nav>
        <main>
          {tab<2&&<div className="tm-tools">
            <Filter label={t.provider} value={filter} options={[
              ['all',local('Все провайдеры','All providers','所有提供商')],
              ...(current?[['current',tab===1?local('Провайдер текущего чата','Chat provider','当前提供商'):local('Аккаунт текущего чата','Chat account','当前账户')]]:[]),
              ...drivers.map(d=>[d,driverName(d)])]} onChange={v=>{choose(v);setAccount('all')}}/>
            {tab===0&&filter!=='current'&&<Filter label={t.account} value={account} onChange={setAccount}
              options={[['all',local('Все аккаунты','All accounts','所有账户')],...visible.map(r=>[r.id,r.name])]}/>}
            {tab===0?<div className="tm-segment">{[t.remaining,t.used].map((name,i)=><button aria-pressed={isUsed===!!i} key={i}
              onClick={()=>setUsed?setUsed(!!i):setPrefs({showUsed:!!i})}>{name}</button>)}</div>:
              <div className="tm-segment">{['24h','7d','30d','90d'].map((v,i)=><button aria-pressed={v===range} key={v}
                onClick={()=>setRange(v)}>{[t.h24,t.d7,t.d30,t.d90][i]}</button>)}</div>}
          </div>}
          {tab===0&&!!enabled.length&&<Visibility drivers={[...new Set(enabled.map(canonicalDriver))]} prefs={mergedPrefs} {...{setPrefs,lang}}/>}
          <TabBoundary key={tab} name={t.tabs[tabs[tab][0]]} lang={lang}>
            {tab===0&&<Overview rows={selected} allHidden={rows.length>0&&available.length===0} now={now} used={isUsed} lang={lang}/>}
            {tab===1&&<HistoryView history={data.history} {...{environmentId,useUsageView}} driver={active} range={range} lang={lang} hiddenDrivers={mergedPrefs.hiddenDrivers}/>}
            {tab===2&&<Agents agents={data.agents} childrenCount={data.childrenCount} lang={lang}/>}
            {tab===3&&<Providers rows={visibleTracked} allHidden={tracked.length>0&&visibleTracked.length===0} now={now} lang={lang}/>}
          </TabBoundary>
        </main>
      </>}
      <footer><div><span className="tm-dot"/>{example?(data.demoLabel??t.demo):local('Данные T3','T3 data','T3 数据')}</div>
        <div title={tokenTitle}>{t.context} <i><b style={{width:(context??0)+'%'}}/></i>{tokenSummary?tokenSummary+' ('+(context===null?'\u2014':pct(context))+')':context===null?'\u2014':pct(context)}</div></footer>
    </div>}
  </div>
}
