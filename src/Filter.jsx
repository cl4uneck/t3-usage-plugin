import React from 'react'
import {ChevronDown} from 'lucide-react'
import {canonicalDriver} from './model.js'

// Account IDs are the same opaque instance IDs used by the existing selector.
export function filterRows(rows, {scope='all',driver='all',account='all',favoriteAccounts=[],selectedAccounts=[],hiddenDrivers=[],hiddenAccounts=[],hiddenGroups=[]}={}) {
  const hidden=new Set(hiddenDrivers.map(canonicalDriver))
  const matches=(list,row)=>list.includes(row.id) || list.includes(row.driver+':'+row.id)
  return (Array.isArray(rows)?rows:[]).filter(row=>row && !hidden.has(canonicalDriver(row.driver)) && !matches(hiddenAccounts,row))
    .filter(row=>scope==='chat' || scope==='current' ? account!=='all' && row.id===account :
      (driver==='all' || canonicalDriver(row.driver)===canonicalDriver(driver)) &&
      (account==='all' || row.id===account) &&
      (scope!=='favorites' || matches(favoriteAccounts,row)) &&
      (scope!=='multiInstance' || matches(selectedAccounts,row)))
    .map(row=>{
      if(!Array.isArray(row.groups) || !hiddenGroups.length) return row
      const groups=row.groups.filter(group=>!hiddenGroups.includes(group.name) && !hiddenGroups.includes(row.driver+':'+group.name) && !hiddenGroups.includes(row.id+':'+group.name))
      return groups.length===row.groups.length?row:{...row,groups}
    })
}

export function Filter({value,onChange,options,label,favoriteAccounts,multiInstance=false,selectedAccounts=[],onToggleSelectedAccount,t={}}) {
  if(multiInstance && options.length>1 && typeof onToggleSelectedAccount==='function') return <fieldset className="tm-select">
    <legend>{label || t?.account || 'Accounts'}</legend>
    {options.map(([v,text])=><label key={v}><input type="checkbox" checked={selectedAccounts.includes(v)}
      onChange={()=>onToggleSelectedAccount(v)}/>{text}</label>)}
  </fieldset>
  return <label className="tm-select"><select aria-label={label} value={value} onChange={e=>onChange(e.target.value)}>
    {options.map(([v,t])=><option key={v} value={v}>{t}</option>)}
    {Array.isArray(favoriteAccounts) && !options.some(([v])=>v==='favorites') && <option value="favorites">{t?.favorites || 'Favorites'}</option>}</select><ChevronDown size={13}/></label>
}
