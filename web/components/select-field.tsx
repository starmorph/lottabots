import {useId,useLayoutEffect,useRef,useState} from 'react'
import type {KeyboardEvent,ReactNode} from 'react'
import {Check,ChevronDown} from 'lucide-react'
import './select-field.css'
type Option={value:string;label:string;description?:string;disabled?:boolean;icon?:ReactNode}
export function SelectField({label,value,options,onChange,disabled=false}:{label:string;value:string;options:Option[];onChange:(value:string)=>void;disabled?:boolean}){
 const id=useId(),trigger=useRef<HTMLButtonElement>(null),menu=useRef<HTMLDivElement>(null),[open,setOpen]=useState(false),[active,setActive]=useState(0)
 const selected=options.find(option=>option.value===value)
 function close(){menu.current?.hidePopover();setOpen(false)}
 function show(){if(disabled)return;setActive(Math.max(0,options.findIndex(option=>option.value===value)));setOpen(true)}
 function choose(index:number){const option=options[index];if(!option||option.disabled)return;onChange(option.value);close();trigger.current?.focus()}
 useLayoutEffect(()=>{if(!open)return;const el=menu.current!,button=trigger.current!;el.showPopover();const r=button.getBoundingClientRect(),below=innerHeight-r.bottom-12,above=r.top-12,height=Math.min(260,Math.max(below,above));el.style.width=`${Math.min(r.width,innerWidth-24)}px`;el.style.left=`${Math.max(12,Math.min(r.left,innerWidth-r.width-12))}px`;el.style.maxHeight=`${height}px`;el.style.top=below>=Math.min(260,el.scrollHeight)?`${r.bottom+6}px`:`${Math.max(12,r.top-el.getBoundingClientRect().height-6)}px`;const dismiss=(event:Event)=>{if(!(event.target instanceof Node)||!el.contains(event.target))close()};window.addEventListener('resize',close);window.addEventListener('scroll',dismiss,true);return()=>{el.hidePopover();window.removeEventListener('resize',close);window.removeEventListener('scroll',dismiss,true)}},[open])
 useLayoutEffect(()=>{if(open)menu.current?.children[active]?.scrollIntoView({block:'nearest'})},[active,open])
 function keyboard(event:KeyboardEvent){
  if(event.key==='Escape'&&open){event.preventDefault();event.stopPropagation();close();return}
  if(event.key==='Tab'){close();return}
  if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){event.preventDefault();if(!open){show();return}const enabled=options.map((o,i)=>o.disabled?-1:i).filter(i=>i>=0),at=enabled.indexOf(active);setActive(event.key==='Home'?enabled[0]:event.key==='End'?enabled.at(-1)!:enabled[(at+(event.key==='ArrowDown'?1:-1)+enabled.length)%enabled.length]);return}
  if((event.key==='Enter'||event.key===' ')&&open){event.preventDefault();choose(active);return}
  if(open&&event.key.length===1&&!event.ctrlKey&&!event.metaKey){const next=options.findIndex(o=>!o.disabled&&o.label.toLowerCase().startsWith(event.key.toLowerCase()));if(next>=0){event.preventDefault();setActive(next)}}
 }
 return <div className="select-field"><span id={`${id}-label`}>{label}</span><button ref={trigger} type="button" role="combobox" aria-labelledby={`${id}-label`} aria-controls={`${id}-list`} aria-expanded={open} aria-haspopup="listbox" aria-activedescendant={open?`${id}-${active}`:undefined} className="select-trigger" disabled={disabled} onClick={()=>open?close():show()} onKeyDown={keyboard}><span className="select-option-label">{selected?.icon}{selected?.label}</span><ChevronDown size={16} aria-hidden="true"/></button><div ref={menu} id={`${id}-list`} popover="auto" role="listbox" aria-labelledby={`${id}-label`} className="select-menu" onToggle={e=>{if(e.newState==='closed')setOpen(false)}}>{options.map((option,i)=><div id={`${id}-${i}`} key={option.value} role="option" aria-selected={option.value===value} aria-disabled={option.disabled||undefined} className={`select-option${i===active?' highlighted':''}`} onPointerMove={()=>!option.disabled&&setActive(i)} onMouseDown={e=>e.preventDefault()} onClick={()=>choose(i)}><span className="select-option-label">{option.icon}<span>{option.label}{option.description&&<small>{option.description}</small>}</span></span>{option.value===value&&<Check size={16} aria-hidden="true"/>}</div>)}</div></div>
}
