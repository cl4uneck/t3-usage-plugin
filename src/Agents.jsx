import React from 'react'
import {Bot,Waypoints} from 'lucide-react'
import {tr} from './i18n.js'
import {compact as ruCompact,palette} from './format.js'

export function Agents({agents,childrenCount,lang='ru'}) {
  const t=tr(lang)
  const local=(ru,en,zh)=>lang==='ru'?ru:lang==='zh'?zh:en
  const num=n=>n.toLocaleString(lang)
  const compact=lang==='ru'?ruCompact:new Intl.NumberFormat(lang,{notation:'compact'}).format
  if(!agents?.length) return <div className="tm-report"><strong>{local('Субагенты в текущем чате','Subagents in this chat','当前对话的子代理')} · {childrenCount??'—'}</strong><p>{local('T3 не передаёт разбивку токенов по агентам в общей истории. Суммы доступны на вкладке «','T3 does not report tokens by agent. For totals, see “','T3 不提供各代理的令牌明细。总量请见“')}{t.tabs.usage}{local('».','”.','”。')}</p></div>
  const amounts=agents.map(a=>a[2]+a[3])
  const sum=amounts.reduce((a,b)=>a+b,0)
  return <>
    <div className="tm-report tm-share">
      <div><strong>{local('Токены текущей сессии','Session tokens','会话令牌')}</strong><span>{num(sum)} {local('всего','total','总计')}</span></div>
      <div>{amounts.map((v,i)=><i key={i} style={{width:v*100/(sum||1)+'%',background:palette[i]}}/>)}</div>
      <div><span>{local('Ведущий','Lead','主代理')} · {compact(amounts[0])}</span><span>{local('Субагенты ·','Subagents ·','子代理 ·')} {compact(sum-amounts[0])}</span></div>
    </div>
    <div className="tm-report">
      <div className="tm-agent"><span>{local('Роль и модель','Role and model','角色和模型')}</span><span>{local('Вход','Input','输入')}</span><span>{local('Выход','Output','输出')}</span><span>{local('Доля','Share','占比')}</span></div>
      {agents.map(([role,model,input,output,status],i)=>{
        const Icon=i?Bot:Waypoints
        return <div key={role} className="tm-agent">
          <div><Icon size={18} color={palette[i]}/><div><strong>{role}</strong><small>{model} · {status}</small></div></div>
          <span>{num(input)}</span><span>{num(output)}</span><strong>{Math.round(amounts[i]*100/(sum||1))}%</strong>
        </div>
      })}
    </div>
    <p>{local('Пример распределения по задачам. В рабочем режиме суммы по агентам скрыты до появления надёжного источника.','Example breakdown. Live totals per agent require a reliable data source.','示例分布。实时代理总量需要可靠的数据来源。')}</p>
  </>
}
