import React,{useState} from 'react'
import {createRoot} from 'react-dom/client'
import {demo} from './demo.js'
import {Monitor} from './Monitor.jsx'
import {DEFAULT_PREFS} from './host'

function Example() {
  const [range,setRange]=useState('24h')
  const [prefs,update]=useState(DEFAULT_PREFS)
  const lang=prefs.lang==='auto'?'en':prefs.lang
  const [theme]=useState('dark')
  const setPrefs=patch=>update(previous=>({...previous,...patch}))
  const now=Date.UTC(2026,11,16,16)
  return <Monitor data={{...demo(now,range),demoLabel:lang==='ru'?'Демонстрационные данные':undefined}} now={now} example inHost={false} initialOpen currentVersion="0.3.0"
    {...{range,setRange,prefs,setPrefs,lang,theme}} used={prefs.showUsed} setUsed={showUsed=>setPrefs({showUsed})}/>
}
createRoot(document.getElementById('monitor')).render(<Example/>)
