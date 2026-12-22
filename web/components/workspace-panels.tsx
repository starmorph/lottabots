import {useEffect,useRef,useState} from 'react'
import type {CSSProperties} from 'react'
import './workspace-panels.css'
const KEY='render-bots-panels'
type Preferences={left:number;right:number;leftOpen:boolean;rightOpen:boolean}
const defaults:Preferences={left:268,right:280,leftOpen:true,rightOpen:true}
function read():Preferences{try{const data=JSON.parse(localStorage.getItem(KEY)||'{}');return {left:Number.isFinite(data.left)?Math.max(240,Math.min(400,data.left)):defaults.left,right:Number.isFinite(data.right)?Math.max(260,Math.min(440,data.right)):defaults.right,leftOpen:typeof data.leftOpen==='boolean'?data.leftOpen:true,rightOpen:typeof data.rightOpen==='boolean'?data.rightOpen:true}}catch{return defaults}}
export function useWorkspacePanels(){
 const [prefs,setPrefs]=useState(read),[width,setWidth]=useState(()=>window.innerWidth),[mobileDetails,setMobileDetails]=useState(false)
 const docked=width>1000,mobile=width<=700
 useEffect(()=>{const resize=()=>{setWidth(innerWidth);setMobileDetails(false)};window.addEventListener('resize',resize);return()=>window.removeEventListener('resize',resize)},[])
 useEffect(()=>{try{localStorage.setItem(KEY,JSON.stringify(prefs))}catch{/* Layout remains usable when browser storage is unavailable. */}},[prefs])
 const details=docked?prefs.rightOpen:mobileDetails
 const leftMax=Math.max(240,Math.min(400,width-360-(docked&&details?260:0)))
 const left=Math.min(prefs.left,leftMax),rightMax=Math.max(260,Math.min(440,width-360-(!mobile?(prefs.leftOpen?left:72):0))),right=Math.min(prefs.right,rightMax)
 return {mobile,docked,details,leftOpen:prefs.leftOpen,left,right,leftMax,rightMax,
  style:{'--roster-width':`${left}px`,'--inspector-width':`${right}px`} as CSSProperties,
  setDetails:(open:boolean)=>docked?setPrefs(p=>({...p,rightOpen:open})):setMobileDetails(open),
  toggleLeft:()=>{setPrefs(p=>({...p,leftOpen:!p.leftOpen}));requestAnimationFrame(()=>document.querySelector<HTMLButtonElement>('.roster .desktop-sidebar-toggle')?.focus())},
  resizeLeft:(value:number)=>setPrefs(p=>({...p,left:Math.max(240,Math.min(leftMax,value))})),
  resizeRight:(value:number)=>setPrefs(p=>({...p,right:Math.max(260,Math.min(rightMax,value))})),
 }
}
export function PanelResizeHandle({side,value,min,max,onChange}:{side:'left'|'right';value:number;min:number;max:number;onChange:(value:number)=>void}){
 const drag=useRef<{x:number;value:number}|null>(null),[resizing,setResizing]=useState(false)
 useEffect(()=>{if(!resizing)return;document.body.classList.add('resizing-panels');return()=>document.body.classList.remove('resizing-panels')},[resizing])
 return <div className={`panel-resizer ${side}`} role="separator" aria-label={side==='left'?'Resize bot sidebar':'Resize bot details'} aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max} aria-valuenow={Math.round(value)} tabIndex={0}
 onPointerDown={event=>{if(event.button!==0)return;event.preventDefault();event.currentTarget.focus();event.currentTarget.setPointerCapture(event.pointerId);drag.current={x:event.clientX,value};setResizing(true)}}
 onPointerMove={event=>{if(drag.current)onChange(drag.current.value+(event.clientX-drag.current.x)*(side==='left'?1:-1))}}
 onPointerUp={event=>{drag.current=null;setResizing(false);if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId)}}
 onLostPointerCapture={()=>{drag.current=null;setResizing(false)}} onPointerCancel={()=>{drag.current=null;setResizing(false)}}
 onDoubleClick={()=>onChange(side==='left'?defaults.left:defaults.right)}
 onKeyDown={event=>{const delta=event.shiftKey?40:10;if(event.key==='Home')onChange(min);else if(event.key==='End')onChange(max);else if(event.key==='ArrowLeft'||event.key==='ArrowRight')onChange(value+(event.key==='ArrowRight'?delta:-delta)*(side==='left'?1:-1));else return;event.preventDefault()}}/>
}
