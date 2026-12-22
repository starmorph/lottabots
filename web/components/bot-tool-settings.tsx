import {FolderOpen,Globe,Terminal,UsersRound,type LucideIcon} from 'lucide-react'
import {CORE_TOOL_CATALOG,type CoreToolId} from '../../shared/contracts/tool-capability.ts'

const groups: {label:string;icon:LucideIcon;tools:CoreToolId[]}[]=[
 {label:'Files & documents',icon:FolderOpen,tools:['files','documents']},
 {label:'Web & computer',icon:Globe,tools:['web_search','web_read','computer']},
 {label:'Code & skills',icon:Terminal,tools:['skills_run','skills_install','coding']},
 {label:'Collaboration',icon:UsersRound,tools:['handoff']},
]
const labels:Record<CoreToolId,string>={documents:'Work with documents',web_read:'Read web pages',files:'Work with files',web_search:'Search the web',computer:'Use computer',skills_install:'Install skills',skills_run:'Run commands',coding:'Use coding agents',handoff:'Hand off work'}


export function BotToolSettings({enabledTools,onChange,available,disabled,sharedModel}:{enabledTools:string[];onChange:(tools:string[])=>void;available?:readonly string[];disabled:boolean;sharedModel:boolean}){
 return <div className="bot-tool-groups">{groups.map(group=><fieldset key={group.label} disabled={disabled}><legend><span className="bot-tool-group-title"><group.icon size={16} strokeWidth={1.75} aria-hidden="true" focusable="false"/>{group.label}</span></legend>{group.tools.map(id=>{
 const tool=CORE_TOOL_CATALOG.find(tool=>tool.id===id)
 if(!tool)return null
 const enabled=enabledTools.includes(id),unavailable=available&&!available.includes(id)
 return <label className="bot-tool-row" key={id}><input type="checkbox" checked={enabled} disabled={!available||(unavailable&&!enabled)} onChange={e=>onChange(e.target.checked?[...new Set([...enabledTools,id])]:enabledTools.filter(tool=>tool!==id))}/><span><span className="bot-tool-label">{labels[id]}{unavailable&&<small>Temporarily unavailable</small>}</span><span className="bot-tool-description">{sharedModel&&id==='coding'?'Use this task’s model to edit files and run tests in the bot’s sandbox.':tool.description}</span></span></label>
 })}</fieldset>)}</div>
}
