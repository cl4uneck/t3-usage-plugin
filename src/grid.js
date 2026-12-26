export const TABS = Object.freeze(['overview','accounts','history','agents','report'])

export const WIDGET_CATALOG = Object.freeze([
  {id:'depletion',defaultSize:'md',defaultVisible:true,subscription:'quotas'},
  {id:'quotas',defaultSize:'lg',defaultVisible:true,subscription:'quotas'},
  {id:'context',defaultSize:'sm',defaultVisible:true,subscription:'context'},
  {id:'accounts',defaultSize:'md',defaultVisible:true,subscription:'quotas'},
  {id:'history-summary',defaultSize:'md',defaultVisible:false,subscription:'history'},
  {id:'agents-summary',defaultSize:'md',defaultVisible:false,subscription:'agents'}
].map(Object.freeze))

export const GRID_PRESETS = Object.freeze({
  default:Object.freeze(['depletion','quotas','context','accounts']),
  compact:Object.freeze(['depletion','context']),
  'all-accounts':Object.freeze(['accounts','quotas','depletion']),
  spending:Object.freeze(['history-summary','depletion','context'])
})

const sizes=['sm','md','lg']
const catalog=new Map(WIDGET_CATALOG.map(widget=>[widget.id,widget]))
const presetIds=name=>Object.hasOwn(GRID_PRESETS,name)?GRID_PRESETS[name]:GRID_PRESETS.default

// Layouts are arrays of {id, visible, size}; unknown or duplicate entries are ignored.
export function normalizeLayout(raw,preset='default') {
  const ids=presetIds(preset), seen=new Set(), result=[]
  const add=(entry,defaults=false)=>{
    if(!entry || typeof entry!=='object' || !catalog.has(entry.id) || seen.has(entry.id)) return
    const item=catalog.get(entry.id)
    seen.add(entry.id)
    result.push({id:item.id,visible:!defaults && typeof entry.visible==='boolean'?entry.visible:ids.includes(item.id),
      size:!defaults && sizes.includes(entry.size)?entry.size:item.defaultSize})
  }
  if(Array.isArray(raw)) for(const entry of raw) add(entry)
  for(const id of [...ids,...WIDGET_CATALOG.map(item=>item.id)]) add({id},true)
  return result
}

export const applyPreset=name=>normalizeLayout(null,name)
export const resetLayout=()=>applyPreset('default')

export function toggleWidget(layout,widgetId) {
  return normalizeLayout(layout).map(item=>item.id===widgetId?{...item,visible:!item.visible}:item)
}

export function moveWidget(layout,widgetId,delta) {
  const result=normalizeLayout(layout), from=result.findIndex(item=>item.id===widgetId)
  if(from<0 || ![-1,1].includes(delta)) return result
  const to=Math.max(0,Math.min(result.length-1,from+delta))
  const [item]=result.splice(from,1)
  result.splice(to,0,item)
  return result
}

export function resizeWidget(layout,widgetId,size) {
  return normalizeLayout(layout).map(item=>{
    if(item.id!==widgetId) return item
    const next=size===undefined?sizes[(sizes.indexOf(item.size)+1)%sizes.length]:size
    return sizes.includes(next)?{...item,size:next}:item
  })
}

// Each non-overview tab owns its own source, independently of overview widgets.
export function activeSubscriptions(layout,activeTab) {
  if(activeTab==='overview') return new Set(normalizeLayout(layout)
    .filter(item=>item.visible).map(item=>catalog.get(item.id).subscription).filter(Boolean))
  const subscription={accounts:'quotas',history:'history',agents:'agents',report:'history'}[activeTab]
  return new Set(subscription?[subscription]:[])
}

// Input is deriveQuotas rows. Forecast ETA is a duration; reset is an absolute time.
// Keep rows and groups intact so unrelated context/history data is never merged.
export function orderDepletionFirst(rows) {
  const rank=row=>{
    let eta=Infinity,reset=Infinity,partialCoverage=!!(row.stale || row.incomplete || row.complete===false)
    for(const group of Array.isArray(row.groups)?row.groups:[]) {
      const groupIncomplete=row.stale || row.incomplete || row.complete===false || group.stale || group.incomplete || group.incompleteWeekly || group.complete===false
      if(groupIncomplete || !Array.isArray(group.windows) || !group.windows.length) partialCoverage=true
      for(const item of Array.isArray(group.windows)?group.windows:[]) {
        const incomplete=groupIncomplete || item.stale || item.incomplete || item.complete===false || item.verified===false
        if(incomplete) partialCoverage=true
        if(!incomplete && item.prediction?.reliable===true && Number.isFinite(item.prediction.eta) && item.prediction.eta>=0)
          eta=Math.min(eta,item.prediction.eta)
        if(!incomplete && Number.isFinite(item.reset)) reset=Math.min(reset,item.reset)
      }
    }
    return {row:{...row,partialCoverage},eta,reset}
  }
  return (Array.isArray(rows)?rows:[]).filter(row=>row && typeof row==='object').map(rank)
    .sort((a,b)=>a.eta-b.eta || a.reset-b.reset).map(item=>item.row)
}
