import React from 'react'
import {ChevronDown} from 'lucide-react'
export function Filter({value,onChange,options,label}) {
  return <label className="tm-select"><select aria-label={label} value={value} onChange={e=>onChange(e.target.value)}>
    {options.map(([v,t])=><option key={v} value={v}>{t}</option>)}</select><ChevronDown size={13}/></label>
}
