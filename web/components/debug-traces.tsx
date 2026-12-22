import {useState} from 'react'
import {ChevronDown} from 'lucide-react'
import type {Bot} from '../lib/api'
import {Icon} from './ui'

export function DebugTraces({bot,onSettings}:{bot:Bot;onSettings:()=>void}){
 const [limit,setLimit]=useState(10)
 const traces=bot.events.filter(event=>event.kind==='debug'&&event.trace)
 function download(){
  const data={version:1,botId:bot.id,exportedAt:new Date().toISOString(),events:traces.map(({id,time,taskId,trace})=>({id,time,taskId,trace}))}
  const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})),link=document.createElement('a')
  link.href=url;link.download=`bot-debug-${bot.id}.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000)
 }
 return <details className="debug-traces" onToggle={event=>{if(!event.currentTarget.open)setLimit(10)}}><summary><span>Debug traces <small>{bot.debugEnabled?'On':'Off'}</small></span><ChevronDown size={14} aria-hidden="true"/></summary><header><span className="debug-traces-description">Model and tool diagnostics</span><div><button className="icon-button" title="Debug settings" aria-label="Debug settings" onClick={onSettings}><Icon name="settings" size={15}/></button><button className="icon-button" title="Download debug traces" aria-label="Download debug traces" disabled={!traces.length} onClick={download}><Icon name="download" size={15}/></button></div></header>
 {!traces.length?<p>{bot.debugEnabled?'New task diagnostics will appear here.':'Enable debug mode in settings to record future tasks.'}</p>:<div className="debug-trace-list">{[...traces].reverse().slice(0,limit).map(event=><details key={event.id} className={event.trace?.state==='failed'?'debug-failed':''}><summary><span>{event.trace!.phase} · {event.trace!.state}{event.trace!.httpStatus?` · HTTP ${event.trace!.httpStatus}`:''}</span><time>{new Date(event.time).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'})}</time></summary><dl>{Object.entries({task:event.taskId,...event.trace}).map(([key,value])=><div key={key}><dt>{key}</dt><dd>{String(value)}</dd></div>)}</dl></details>)}</div>}
 {traces.length>limit&&<button type="button" className="recent-activity-action" onClick={()=>setLimit(value=>value+10)}>Show {Math.min(10,traces.length-limit)} older {traces.length-limit===1?'trace':'traces'}</button>}
 </details>
}
