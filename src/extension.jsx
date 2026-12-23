import React,{memo,useState} from 'react'
import {Monitor} from './Monitor.jsx'
import {tr} from './i18n.js'
import {useProfilePrefs,detectCapabilities,LiveHistory,useClock,useTracking,useHostLang,useHostTheme,useUpdateCheck,openExtensionSettings} from './host.jsx'

const currentVersion=(typeof host !== 'undefined' && host?.manifest?.version) || '0.2.2'

const Live=memo(function Live({environmentId,providers,model,providerInstanceId,childrenCount,usedTokens,maxTokens,usedPercentage}) {
  const [range,setRange]=useState('24h')
  const [prefs,setPrefs]=useProfilePrefs()
  const now=useClock(prefs.pollIntervalMs)
  const {rows:tracked,sourceScope,observedNow}=useTracking(environmentId,providers,now)
  const hostLang=useHostLang()
  const lang=prefs.lang==='auto'?hostLang:prefs.lang
  const theme=useHostTheme()
  const updateInfo=useUpdateCheck({enabled:prefs.checkUpdates,currentVersion,now,dismissedUpdate:prefs.dismissedUpdate})
  const capabilities=detectCapabilities()
  const data={tracked,sourceScope,model,providerInstanceId,childrenCount,context:{usedTokens,maxTokens,usedPercentage}}
  return <div className={'t3-monitor tm-overlay tm-size-'+prefs.size+' tm-'+theme}>
    <Monitor
      data={data}
      now={observedNow}
      HistoryView={LiveHistory}
      used={prefs.showUsed}
      setUsed={v=>setPrefs({showUsed:!!v})}
      range={range}
      setRange={setRange}
      prefs={prefs}
      setPrefs={setPrefs}
      lang={lang}
      theme={theme}
      updateInfo={updateInfo}
      onOpenSettings={openExtensionSettings}
      onDismissUpdate={version=>setPrefs({dismissedUpdate:version})}
      currentVersion={currentVersion}
      capabilities={capabilities}
    />
  </div>
})

const updateInstructions={
  ru:'Для установки из GitHub выбери Check for updates в T3. Для ZIP-архива открой Settings → Extensions → Browse и выбери новый архив.',
  en:'For GitHub installs, use Check for updates in T3. For manual ZIP installs, select the new archive in Settings → Extensions → Browse.',
  zh:'从 GitHub 安装的扩展，请在 T3 中选择 Check for updates。手动安装的 ZIP 扩展，请在 Settings → Extensions → Browse 中选择新压缩包。'
}

function ExtensionSettingsCard() {
  const [prefs,setPrefs]=useProfilePrefs()
  const hostLang=useHostLang()
  const lang=prefs.lang==='auto'?hostLang:prefs.lang
  const theme=useHostTheme()
  const t=tr(lang)
  const updateInfo=useUpdateCheck({enabled:prefs.checkUpdates,currentVersion,now:Date.now()})
  return <div className={'t3-monitor tm-'+theme}>
    <div className="tm-settings">
      <div>
        <strong>v{currentVersion}</strong>
        {updateInfo&&<span className="tm-tag">{t.updateAvailable} ↑ v{updateInfo.version}</span>}
      </div>
      {updateInfo&&<p>{updateInstructions[lang]}</p>}
      <label>{t.checkUpdates}
        <input type="checkbox" checked={prefs.checkUpdates} onChange={e=>setPrefs({checkUpdates:e.target.checked})}/>
      </label>
      <label>{t.language}
        <select value={prefs.lang} onChange={e=>setPrefs({lang:e.target.value})}>
          <option value="en">English</option><option value="ru">Русский</option><option value="zh">中文</option>
          <option value="auto">{lang==='ru'?'Авто (T3)':lang==='zh'?'自动 (T3)':'Auto (T3)'}</option>
        </select>
      </label>
      <label>{t.pollInterval}
        <select value={prefs.pollIntervalMs} onChange={e=>setPrefs({pollIntervalMs:Number(e.target.value)})}>
          {[15,30,60,120].map(s=><option key={s} value={s*1000}>{s}{lang==='ru'?'с':lang==='zh'?'秒':'s'}</option>)}
        </select>
      </label>
      <div>{t.size}
        <div className="tm-segment" role="group" aria-label={t.size}>
          {['sm','md','lg'].map((size,i)=><button key={size} type="button" aria-pressed={prefs.size===size}
            onClick={()=>setPrefs({size})}>{[t.sizeS,t.sizeM,t.sizeL][i]}</button>)}
        </div>
      </div>
      <label>{t.opacity} {prefs.opacity}%
        <input type="range" aria-label={t.opacity} min="50" max="100" step="5" value={prefs.opacity}
          onChange={e=>setPrefs({opacity:Number(e.target.value)})}/>
      </label>
      <button type="button" disabled={prefs.position===null} onClick={()=>setPrefs({position:null})}>{t.resetPosition}</button>
    </div>
  </div>
}

if(typeof host!=='undefined'&&typeof host.settings==='function') host.settings(ExtensionSettingsCard)

// Do not forward messages, streaming status or unrelated chat props.
if(typeof host!=='undefined'&&typeof host.register==='function')
  host.register('chat.overlay',state=>state.embedded?null:
    <Live key={state.environmentId} environmentId={state.environmentId} providers={state.providers}
      model={state.model} providerInstanceId={state.providerInstanceId}
      childrenCount={Array.isArray(state.subagents)?state.subagents.length:null}
      usedTokens={state.context?.usedTokens ?? state.context?.tokensUsed} maxTokens={state.context?.maxTokens ?? state.context?.contextWindow ?? state.context?.totalTokens}
      usedPercentage={state.context?.usedPercentage}/>)
