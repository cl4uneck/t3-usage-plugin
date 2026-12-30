import {useEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import {normalizeCompanionPopoutUrl} from './storage.js'

export function openCompanionPopout(raw, win = globalThis.window) {
  const url = normalizeCompanionPopoutUrl(raw)
  if (!url) return {ok:false, reason:'WIN03_UNAVAILABLE', fallbackToWin03:true}
  try {
    // With noopener some browsers return null even for a successful launch.
    const opened = win.open(url, 't3-usage-monitor-popout', 'noopener,noreferrer,width=460,height=640')
    if (opened) return {ok:true}
    return {ok:false, reason:'POPOUT_BLOCKED', unconfirmed:true}
  } catch {
    return {ok:false, reason:'POPOUT_BLOCKED'}
  }
}

export function detectPopoutSupport(win = globalThis.window) {
  if (typeof win?.documentPictureInPicture?.requestWindow === 'function')
    return {supported:true, mode:'document-pip', reason:null}
  if (typeof win?.open === 'function') return {supported:true, mode:'window-open', reason:null}
  return {supported:false, mode:'none', reason:'UNSUPPORTED'}
}

export function clampWindowBounds(bounds = {}, screens = []) {
  const list = (Array.isArray(screens) ? screens : [screens]).filter(s => s &&
    Number.isFinite(s.width ?? s.availWidth) && Number.isFinite(s.height ?? s.availHeight) &&
    (s.width ?? s.availWidth) > 0 && (s.height ?? s.availHeight) > 0)
  if (!list.length) return {...bounds}
  const areas = list.map(s => ({x:s.x ?? s.left ?? s.availLeft ?? 0, y:s.y ?? s.top ?? s.availTop ?? 0,
    width:s.width ?? s.availWidth, height:s.height ?? s.availHeight, primary:s.primary ?? s.isPrimary}))
  const x = Number.isFinite(bounds.x) ? bounds.x : areas[0].x
  const y = Number.isFinite(bounds.y) ? bounds.y : areas[0].y
  const width = Number.isFinite(bounds.width) && bounds.width > 0 ? bounds.width : 650
  const height = Number.isFinite(bounds.height) && bounds.height > 0 ? bounds.height : 600
  const area = areas.find(s => x < s.x+s.width && x+width > s.x && y < s.y+s.height && y+height > s.y)
    ?? areas.find(s => s.primary) ?? areas[0]
  const w = Math.min(width,area.width), h = Math.min(height,area.height)
  return {x:Math.max(area.x,Math.min(x,area.x+area.width-w)), y:Math.max(area.y,Math.min(y,area.y+area.height-h)), width:w, height:h}
}

function copyStyles(source, target) {
  const doc = source.document
  for (const sheet of Array.from(doc?.styleSheets ?? [])) {
    try {
      const css = Array.from(sheet.cssRules ?? [], rule => rule.cssText).join('\n')
      if (!css.includes('.t3-monitor') && !css.includes('.tm-')) continue
      const style = target.createElement('style')
      style.textContent = css
      target.head.appendChild(style)
    } catch { /* Cross-origin stylesheets cannot be read. */ }
  }
  const roots = [doc?.documentElement, doc?.querySelector?.('.t3-monitor')].filter(Boolean)
  for (const root of roots) {
    const computed = source.getComputedStyle?.(root)
    if (!computed) continue
    for (const name of Array.from(computed)) if (name.startsWith('--'))
      target.documentElement.style.setProperty(name, computed.getPropertyValue(name))
  }
}

export async function openPopoutWindow({win = globalThis.window, title = 'T3 Usage Monitor', bounds, preferPip = true} = {}) {
  const support = detectPopoutSupport(win)
  if (!support.supported) return {ok:false, reason:'UNSUPPORTED', fallbackToWin03:true}
  let popoutWindow, mode
  try {
    if (preferPip && support.mode === 'document-pip') {
      mode = 'document-pip'
      const options = {}
      if (Number.isFinite(bounds?.width) && bounds.width > 0) options.width = bounds.width
      if (Number.isFinite(bounds?.height) && bounds.height > 0) options.height = bounds.height
      popoutWindow = await win.documentPictureInPicture.requestWindow(options)
    } else if (typeof win.open === 'function') {
      mode = 'window-open'
      const safeBounds = bounds ? clampWindowBounds(bounds, win.screen ? [win.screen] : []) : {}
      const features = ['popup=yes','noopener=no', ...Object.entries({left:safeBounds.x,top:safeBounds.y,width:safeBounds.width,height:safeBounds.height})
        .filter(([,value]) => Number.isFinite(value)).map(([key,value]) => `${key}=${Math.round(value)}`)].join(',')
      popoutWindow = win.open('', 't3-usage-monitor-popout', features)
    } else return {ok:false, reason:'UNSUPPORTED', fallbackToWin03:true}
    if (!popoutWindow) return {ok:false, reason:'POPOUT_BLOCKED', fallbackToWin03:true}
    const doc = popoutWindow.document
    doc.title = title
    copyStyles(win, doc)
    const container = doc.createElement('div')
    doc.body.appendChild(container)
    let closed = false
    return {ok:true, mode, popoutWindow, container, close() {
      if (closed) return
      closed = true
      container.remove()
      popoutWindow.close()
    }}
  } catch {
    try { popoutWindow?.close() } catch { /* Window may already be gone. */ }
    return {ok:false, reason:'POPOUT_BLOCKED', fallbackToWin03:true}
  }
}

export function SecondaryWindow({enabled, open, onClose, title, theme, bounds, onBoundsChange, onError, children}) {
  const [container, setContainer] = useState(null)
  const callbacks = useRef({onClose,onBoundsChange,onError})
  callbacks.current = {onClose,onBoundsChange,onError}
  const initial = useRef({title,bounds})
  initial.current = {title,bounds}
  useEffect(() => {
    if (!enabled || !open) return
    let disposed = false, result, notified = false
    const closed = () => {
      if (disposed || notified) return
      notified = true
      const w = result?.popoutWindow
      w?.removeEventListener('pagehide',closed)
      w?.removeEventListener('beforeunload',closed)
      w?.removeEventListener('resize',changed)
      w?.removeEventListener('move',changed)
      setContainer(null)
      callbacks.current.onClose?.()
    }
    const changed = () => {
      if (!result?.ok) return
      const w = result.popoutWindow
      callbacks.current.onBoundsChange?.({x:w.screenX,y:w.screenY,width:w.outerWidth,height:w.outerHeight})
    }
    openPopoutWindow(initial.current).then(value => {
      if (disposed) { if (value.ok) value.close(); return }
      if (!value.ok) { callbacks.current.onError?.(value); return }
      result = value
      const w = value.popoutWindow
      w.addEventListener('pagehide',closed)
      w.addEventListener('beforeunload',closed)
      w.addEventListener('resize',changed)
      w.addEventListener('move',changed)
      setContainer(value.container)
    })
    return () => {
      disposed = true
      if (result?.ok) {
        const w = result.popoutWindow
        w.removeEventListener('pagehide',closed)
        w.removeEventListener('beforeunload',closed)
        w.removeEventListener('resize',changed)
        w.removeEventListener('move',changed)
        result.close()
      }
    }
  }, [enabled,open])
  useEffect(() => {
    if (container) container.className = theme === 'light' ? 'tm-light' : ''
  }, [container,theme])
  return enabled && open && container ? createPortal(children,container) : null
}
