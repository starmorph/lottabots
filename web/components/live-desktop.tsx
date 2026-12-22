import {useEffect,useRef} from 'react'
import type RFB from '@novnc/novnc'
import {usePrivateSession} from './private-session'

export function LiveDesktop({id,epoch,onReady,onDisconnect,paused}:{id:string;epoch:number;onReady:()=>void;onDisconnect:(message:string)=>void;paused:boolean}){
 const {scope}=usePrivateSession(),container=useRef<HTMLDivElement>(null),client=useRef<RFB|null>(null)
 const callbacks=useRef({onReady,onDisconnect});callbacks.current={onReady,onDisconnect}
 useEffect(()=>{
  let closed=false,rfb:RFB|undefined
  const controller=new AbortController()
  const timer=setTimeout(()=>{if(!closed){callbacks.current.onDisconnect('The computer connection timed out. Take control again to reconnect.');rfb?.disconnect();}},15000)
  void (async()=>{
   const [{default:RFB},{ticket}]=await Promise.all([import('@novnc/novnc'),scope.json<{ticket:string}>(`/api/desktops/${id}/connect`,{epoch},controller.signal)])
   scope.assertActive();if(closed||!container.current)return
   const url=new URL(`/api/desktops/${id}/vnc`,window.location.href);url.protocol=url.protocol==='https:'?'wss:':'ws:'
   rfb=new RFB(container.current,url.href,{wsProtocols:['binary',`ticket.${ticket}`]});client.current=rfb
   rfb.scaleViewport=true;rfb.resizeSession=false;rfb.focusOnClick=true;rfb.qualityLevel=7;rfb.background='transparent'
   rfb.addEventListener('connect',()=>{clearTimeout(timer);if(!closed){rfb?.focus();callbacks.current.onReady()}})
   rfb.addEventListener('disconnect',()=>{clearTimeout(timer);if(!closed)callbacks.current.onDisconnect('Computer connection lost. Take control again to reconnect. Your input was not replayed.')})
  })().catch(error=>{clearTimeout(timer);if(!closed)callbacks.current.onDisconnect(error.message)})
  return()=>{closed=true;clearTimeout(timer);controller.abort();rfb?.disconnect();client.current=null}
 },[id,epoch,scope])
 useEffect(()=>{if(client.current)client.current.viewOnly=paused},[paused])
 return <div ref={container} className="live-desktop" aria-label="Interactive remote desktop"/>
}
