import {useLayoutEffect,useRef,useState} from 'react'
import type {ReactNode} from 'react'

/** Retain the last activity until its space has finished collapsing. */
export function ActivityPresence({visible,children}:{visible:boolean;children:ReactNode}){
 const host=useRef<HTMLDivElement>(null)
 const [retained,setRetained]=useState<ReactNode>(visible?children:null)
 useLayoutEffect(()=>{if(visible)setRetained(children)},[visible,children])
 useLayoutEffect(()=>{
  const element=host.current
  if(visible||!element)return
  const preference=matchMedia('(prefers-reduced-motion: reduce)')
  if(preference.matches){setRetained(null);return}
  // Cancel the transcript's flex gap too, so unmounting cannot cause a final jump.
  const gap=element.parentElement?parseFloat(getComputedStyle(element.parentElement).rowGap)||0:0
  const animation=element.animate([
   {height:`${element.getBoundingClientRect().height}px`,opacity:1,marginBottom:'0px'},
   {height:'0px',opacity:0,marginBottom:`${-gap}px`},
  ],{duration:200,easing:'ease-out',fill:'forwards'})
  const finish=()=>setRetained(null)
  animation.onfinish=finish
  const reduce=()=>{if(preference.matches){animation.finish();finish()}}
  preference.addEventListener('change',reduce)
  return()=>{animation.onfinish=null;animation.cancel();preference.removeEventListener('change',reduce)}
 },[visible])
 if(!visible&&!retained)return null
 return <div ref={host} className="activity-presence" inert={!visible} aria-hidden={!visible} style={!visible?{overflow:'hidden',pointerEvents:'none'}:undefined}>{visible?children:retained}</div>
}
