import React from 'react'
import {Activity,CodeXml,Orbit,Pi,Sun,Terminal} from 'lucide-react'

const icons={codex:Terminal,antigravity:Orbit,claudeAgent:Sun,opencode:CodeXml,pi:Pi}

export function ProviderIcon({driver,size=16}) {
  const Icon=Object.hasOwn(icons,driver)?icons[driver]:Activity
  return <span className={'tm-brand '+driver} aria-hidden="true"><Icon size={size}/></span>
}
