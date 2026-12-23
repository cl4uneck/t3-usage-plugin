import React from 'react'
import {Move,RotateCcw} from 'lucide-react'
import {driverName,canonicalDriver} from './model.js'
import {tr} from './i18n.js'
import {ProviderIcon} from './ProviderIcon.jsx'

export const DEFAULT_PREFS={
  hiddenDrivers:[],lang:'en',size:'md',opacity:100,position:null,pollIntervalMs:30000,
  checkUpdates:true,dismissedUpdate:null,showUsed:false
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

export function Settings({drivers,prefs,setPrefs,lang,currentVersion,onOpenSettings,onDrag,dragBtnRef}) {
  const t=tr(lang)
  return <div className="tm-settings">
    <div>
      <button ref={dragBtnRef} onClick={onDrag}><Move size={15}/>{t.dragMode}</button>
      <button disabled={prefs.position===null} onClick={()=>setPrefs({position:null})}><RotateCcw size={14}/>{t.resetPosition}</button>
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
    <div>
      <label><input type="checkbox" checked={prefs.checkUpdates} onChange={e=>setPrefs({checkUpdates:e.target.checked})}/>{t.checkUpdates}</label>
      <span>v{currentVersion}</span>
    </div>
    <button onClick={()=>onOpenSettings()}>{t.openT3Settings}</button>
  </div>
}
