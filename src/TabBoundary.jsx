import React from 'react'
import {tr} from './i18n.js'

// Keep navigation and the rest of T3 usable if one report fails to render.
export class TabBoundary extends React.Component {
  state={failed:false}
  static getDerivedStateFromError() {return {failed:true}}
  render() {
    if(!this.state.failed) return this.props.children
    const {lang='ru',name}=this.props
    const t=tr(lang)
    const message=lang==='en'
      ?`The “${name}” tab is temporarily unavailable. You can still open the other tabs.`
      :lang==='zh'
        ?`“${name}”选项卡暂时不可用。你仍可打开其他选项卡。`
        :`Вкладка «${name}» временно недоступна. Остальные вкладки можно открыть.`
    return <div role="alert">
      <p>{message}</p>
      <button type="button" onClick={()=>this.setState({failed:false})}>{t.retry}</button>
    </div>
  }
}
