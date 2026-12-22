import type {ReactNode} from 'react'
import type {LucideIcon} from 'lucide-react'
import './settings-list.css'

/** A titled list with an optional action on the same line as its title. */
export function ListGroup({title,action,children}:{title:string;action?:ReactNode;children:ReactNode}){
 return <section className="list-group" aria-label={title}>
  <header className="list-group-head"><h4>{title}</h4>{action&&<div className="list-row-end">{action}</div>}</header>
  {children}
 </section>
}

/** One compact row: icon, title with an optional status pill, a muted detail line and trailing controls. */
export function ListRow({icon:Icon,title,status,meta,children}:{icon:LucideIcon;title:ReactNode;status?:{label:string;active:boolean};meta?:ReactNode;children?:ReactNode}){
 return <div className="list-row">
  <Icon size={18} strokeWidth={1.75} aria-hidden="true"/>
  <div className="list-row-main">
   <div className="list-row-title"><span>{title}</span>{status&&<span className={`workspace-trigger-status${status.active?' active':''}`}>{status.label}</span>}</div>
   {meta&&<span className="list-row-meta">{meta}</span>}
  </div>
  {children&&<div className="list-row-end">{children}</div>}
 </div>
}

/** Joined single-choice control for short option sets such as Allow / Ask / Deny. */
export function ChoiceGroup<T extends string>({label,value,options,onChange,disabled=false}:{label:string;value:T;options:readonly {value:T;label:string;disabled?:boolean}[];onChange:(value:T)=>void;disabled?:boolean}){
 return <div className="choice-group" role="radiogroup" aria-label={label}>
  {options.map(option=><button key={option.value} type="button" role="radio" aria-checked={value===option.value} disabled={disabled||option.disabled} onClick={()=>onChange(option.value)}>{option.label}</button>)}
 </div>
}
