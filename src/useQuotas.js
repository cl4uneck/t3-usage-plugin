import {useMemo,useRef,useEffect} from 'react'
import {deriveQuotas} from './quotas.js'

// Live is keyed by environment. Commit samples only after React commits the view.
export function useQuotas({tracked,demoSamples},now) {
  const previous=useRef(null)
  const result=useMemo(()=>deriveQuotas(tracked,now,previous.current??undefined,demoSamples),
    [tracked,now,demoSamples])
  useEffect(()=>{previous.current=result.samples},[result])
  return result.rows
}
