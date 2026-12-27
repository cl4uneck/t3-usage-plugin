import React,{useState,useEffect} from 'react'
import {Move,RotateCcw} from 'lucide-react'
import {driverName,canonicalDriver} from './model.js'
import {tr} from './i18n.js'
import {normalizeColorThresholds} from './model.js'
import {normalizeLayout,applyPreset,resetLayout,moveWidget,resizeWidget,toggleWidget} from './grid.js'
import {ProviderIcon} from './ProviderIcon.jsx'

import {UPDATE_COMMANDS,RELEASES_PAGE_URL} from './host'

function UpdateSettings({t,updates,currentVersion,builtForT3Version}) {
  const windows=/^Win/i.test(navigator.userAgentData?.platform||navigator.platform)
  const [shell,setShell]=useState(windows?'powershell':'bash')
  const [feedback,setFeedback]=useState(null)
  useEffect(()=>{
    if(!feedback) return
    const timer=setTimeout(()=>setFeedback(null),2500)
    return ()=>clearTimeout(timer)
  },[feedback])
  async function copy() {
    try {
      await navigator.clipboard.writeText(UPDATE_COMMANDS[shell])
      setFeedback('copied')
    } catch { setFeedback('manual') }
  }
  return <section className="tm-updates">
    <div><strong>{t.frontendUpdates}</strong><span>v{currentVersion}</span></div>
    {builtForT3Version&&<span>{t.frontendVersion} v{builtForT3Version.replace(/^v/,'')}</span>}
    {updates.map(({id,title,dismiss})=><div key={id}>
      <strong>{title}</strong><button onClick={dismiss}>{t.dismiss}</button>
    </div>)}
    <div>
      <div className="tm-segment" role="group" aria-label={t.shell}>
        {['powershell','bash'].map((value,i)=><button key={value} aria-pressed={shell===value}
          onClick={()=>{setShell(value);setFeedback(null)}}>{i?'Bash':'PowerShell'}</button>)}
      </div>
      <button onClick={copy} aria-live="polite">{feedback==='copied'?t.copied:t.copyCommand}</button>
      <a href={RELEASES_PAGE_URL} target="_blank" rel="noopener noreferrer">{t.releases}</a>
    </div>
    {feedback==='manual'&&<code>{UPDATE_COMMANDS[shell]}</code>}
    <small>{t.restore}</small>
  </section>
}

export function Visibility({drivers,prefs,setPrefs,lang}) {
  const {hiddenDrivers}=prefs
  const hidden=new Set(hiddenDrivers.map(canonicalDriver))
  return <div className="tm-visibility" role="group" aria-label={tr(lang).visibleProviders}>
    {[...new Set(drivers.map(canonicalDriver))].map(driver=><label key={driver}>
      <input type="checkbox" checked={!hidden.has(driver)} onChange={e=>setPrefs({
        hiddenDrivers:e.target.checked?hiddenDrivers.filter(d=>canonicalDriver(d)!==driver):[...hidden,driver]
      })}/>
      <ProviderIcon driver={driver} size={14}/>{driverName(driver)}
    </label>)}
  </div>
}

export function Settings({drivers,prefs,setPrefs,lang,currentVersion,updates,builtForT3Version,onDrag,dragBtnRef,layout,onLayoutChange,storageHealth,onClearStorageHealth}) {
  const t=tr(lang)
  const [warningDismissed,setWarningDismissed]=useState(false)
  const thresholds=normalizeColorThresholds(prefs.colorThresholds)
  const items=Array.isArray(layout)?normalizeLayout(layout):[]
  return <div className="tm-settings">
    <UpdateSettings {...{t,updates,currentVersion,builtForT3Version}}/>
    <div>
      <button ref={dragBtnRef} onClick={onDrag}><Move size={15}/>{t.dragMode}</button>
      <button disabled={prefs.position===null} onClick={()=>{dragBtnRef?.current?.focus();setPrefs({position:null})}}><RotateCcw size={14}/>{t.resetPosition}</button>
    </div>
    <div>{t.size}
      <div className="tm-segment" role="group" aria-label={t.size}>
        {['sm','md','lg'].map((size,i)=><button key={size} aria-pressed={prefs.size===size}
          onClick={()=>setPrefs({size})}>{[t.sizeS,t.sizeM,t.sizeL][i]}</button>)}
      </div>
    </div>
    <label>{t.language}
      <select value={prefs.lang} onChange={e=>setPrefs({lang:e.target.value})}>
        <option value="en">English</option><option value="ru">Русский</option><option value="zh">中文</option>
        <option value="auto">{lang==='ru'?'Авто (T3)':lang==='zh'?'自动 (T3)':'Auto (T3)'}</option>
      </select>
    </label>
    <label>{t.opacity} {prefs.opacity}%
      <input aria-label={t.opacity} type="range" min="50" max="100" step="5" value={prefs.opacity}
        onChange={e=>setPrefs({opacity:Number(e.target.value)})}/>
    </label>
    <strong>{t.visibleProviders}</strong>
    <Visibility {...{drivers,prefs,setPrefs,lang}}/>
    <label>{t.pollInterval}
      <select value={prefs.pollIntervalMs} onChange={e=>setPrefs({pollIntervalMs:Number(e.target.value)})}>
        {[15,30,60,120].map(s=><option key={s} value={s*1000}>{s}{lang==='ru'?'с':lang==='zh'?'秒':'s'}</option>)}
      </select>
    </label>
    <label>{t.checkUpdates}<input type="checkbox" checked={prefs.checkUpdates} onChange={e=>setPrefs({checkUpdates:e.target.checked})}/></label>
    <section className="tm-settings-section">
      <strong>{t.colorThresholds}</strong>
      <small>{t.colorThresholdsNote}</small>
      <label>{t.warnThreshold}<input type="number" min={2} max={95} value={thresholds.warn}
        onChange={e=>{const value=Number(e.target.value); if(Number.isInteger(value)&&value>thresholds.danger&&value<=95) setPrefs({colorThresholds:{...thresholds,warn:value}})}}/></label>
      <label>{t.dangerThreshold}<input type="number" min={1} max={thresholds.warn-1} value={thresholds.danger}
        onChange={e=>{const value=Number(e.target.value); if(Number.isInteger(value)&&value>=1&&value<thresholds.warn) setPrefs({colorThresholds:{...thresholds,danger:value}})}}/></label>
    </section>
    <label>{t.historyRetention}
      <select value={prefs.historyRetention??'90d'} onChange={e=>setPrefs({historyRetention:e.target.value})}>
        {['7d','30d','90d','180d','365d'].map(value=><option key={value} value={value}>{value}</option>)}
      </select>
    </label>
    {Array.isArray(layout)&&typeof onLayoutChange==='function'&&<section className="tm-settings-section">
      <label>{t.gridPreset}<select value={prefs.gridPreset??'default'} onChange={e=>{setPrefs({gridPreset:e.target.value});onLayoutChange(applyPreset(e.target.value))}}>
        {['default','compact','all-accounts','spending'].map((value,i)=><option key={value} value={value}>{[t.presetDefault,t.presetCompact,t.presetAllAccounts,t.presetSpending][i]}</option>)}
      </select></label>
      <div className="tm-layout-list">{items.map((item,index)=><div className="tm-layout-item" key={item.id}>
        <span>{item.id}</span>
        <button aria-label={`${t.moveUp}: ${item.id}`} disabled={index===0} onClick={()=>onLayoutChange(moveWidget(items,item.id,-1))}>{"\u2191"}</button>
        <button aria-label={`${t.moveDown}: ${item.id}`} disabled={index===items.length-1} onClick={()=>onLayoutChange(moveWidget(items,item.id,1))}>{"\u2193"}</button>
        <button aria-label={`${t.changeSize}: ${item.id}`} onClick={()=>onLayoutChange(resizeWidget(items,item.id))}>{item.size.toUpperCase()}</button>
        <button aria-label={`${item.visible?t.hide:t.show}: ${item.id}`} aria-pressed={item.visible} onClick={()=>onLayoutChange(toggleWidget(items,item.id))}>{item.visible?t.hide:t.show}</button>
      </div>)}</div>
      <button onClick={()=>{setPrefs({gridPreset:'default'});onLayoutChange(resetLayout())}}>{t.resetLayout}</button>
    </section>}
    <section className="tm-settings-section">
      <label>{t.enablePopout}<input type="checkbox" checked={prefs.popoutEnabled===true} onChange={e=>setPrefs({popoutEnabled:e.target.checked})}/></label>
      <small>{t.popoutCapability}</small>
    </section>
    {!warningDismissed&&(storageHealth?.corruptedKeys?.length>0||storageHealth?.writeErrors>0)&&<div className="tm-storage-warning" role="alert">
      <span>{t.storageWarning}</span><button onClick={()=>{onClearStorageHealth?.();setWarningDismissed(true)}}>{onClearStorageHealth?t.clear:t.dismiss}</button>
    </div>}
  </div>
}
