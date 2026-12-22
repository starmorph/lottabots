import {LoadingIndicator,LoadingLabel} from './loading'
import { useEffect, useRef, useState } from 'react'
import type { Bot, Desktop } from '../lib/api'
import { usePrivateSession,usePrivateApi } from './private-session'
import { Icon } from './ui'
import {LiveDesktop} from './live-desktop'
function useDesktopFrame(desktop:Desktop|null,enabled=true){
 const {scope}=usePrivateSession()
 const current=useRef(desktop);current.current=desktop
 const [frame,setFrame]=useState(''),ready=desktop?.status==='ready'
 useEffect(()=>{
   if(!desktop||!ready||!enabled){setFrame('');return}
   let closed=false,url='',timer:ReturnType<typeof setTimeout>,version=-1
   const controller=new AbortController()
   async function load(){try{const active=current.current;if(active&&active.frameVersion!==version){const blob=await scope.blob(`/api/desktops/${active.id}/frame`,controller.signal);{if(closed)return;const next=URL.createObjectURL(blob);setFrame(next);if(url)URL.revokeObjectURL(url);url=next;version=active.frameVersion}}}catch{/* Connection errors are surfaced by workspace polling. */}finally{if(!closed)timer=setTimeout(load,700)}}
   void load();return()=>{closed=true;controller.abort();clearTimeout(timer);if(url)URL.revokeObjectURL(url)}
 },[desktop?.id,ready,enabled,scope])
 return frame
}
export function ComputerPreview({bot,onOpen,enabled}:{bot:Bot;onOpen:()=>void;enabled:boolean}){
 const frame=useDesktopFrame(bot.desktop,enabled)
 return <button className="computer-preview" onClick={onOpen} aria-label={`Open ${bot.name}'s computer`}><span className="flex flex-col gap-1 text-left"><span>Computer</span><span className="text-xs text-muted">Open screen<Icon name="expand" size={12}/></span></span><span className="computer-thumbnail">{frame?<img src={frame} alt="Computer preview"/>:bot.desktop&&['starting','booting','ready'].includes(bot.desktop.status)?<LoadingIndicator size={24}/>:<Icon name="screen" size={24}/>}</span></button>
}
export function DesktopViewer({bot,operate,onClose,error}:{bot:Bot;operate:(op:string)=>Promise<unknown>;onClose:()=>void;error:string}){
 const api=usePrivateApi(),d=bot.desktop,ready=d?.status==='ready'
 const [control,setControl]=useState<{id:string;epoch:number}|null>(null),[connected,setConnected]=useState(false)
 const [capturing,setCapturing]=useState(false),[typing,setTyping]=useState(false)
 const [pending,setPending]=useState(false),[localError,setLocalError]=useState(''),[paste,setPaste]=useState(''),[showPaste,setShowPaste]=useState(false)
 const frame=useDesktopFrame(d,!control),dialog=useRef<HTMLDialogElement>(null),mounted=useRef(false)
 const unavailable=!!d&&['stopped','interrupted','cleanup-needed','dispatch-unknown','error','failed'].includes(d.status)
 const active=useRef(control);active.current=control
 function release(){active.current=null;setControl(null);setConnected(false);setShowPaste(false)}
 useEffect(()=>{mounted.current=true;dialog.current?.showModal();return()=>{mounted.current=false;active.current=null;dialog.current?.close()}},[])
 useEffect(()=>{if(control&&(!ready||d?.id!==control.id||d.epoch>control.epoch))release()},[d?.id,d?.epoch,ready,control])
 async function takeControl(){
  setPending(true);setLocalError('')
  try{
   if(!d?.vncReady)throw new Error('The desktop connection is unavailable. An existing computer may need to be restarted to use the new controls.')
   const result=await operate('control') as {desktop?:Desktop}
   if(!mounted.current)return
   const target=result.desktop
   if(!target||target.status!=='ready'||target.draining)throw new Error('The previous action is still finishing. Wait a moment, then take control again.')
   setConnected(false);setControl({id:target.id,epoch:target.epoch})
  }catch(e){if(mounted.current)setLocalError((e as Error).message)}finally{if(mounted.current)setPending(false)}
 }
 async function typePaste(){
  const target=active.current;if(!target||!paste||typing)return
  setTyping(true);setLocalError('')
  try{await api(`/api/desktops/${target.id}/action`,{action:{action:'type',text:paste},epoch:target.epoch});if(active.current===target){setPaste('');setShowPaste(false)}}
  catch(e){if(active.current===target){release();setLocalError((e as Error).message)}}
  finally{if(mounted.current)setTyping(false)}
 }
 return <dialog ref={dialog} className="computer-fullscreen" aria-label={`${bot.name}'s computer`} onCancel={e=>{e.preventDefault();if(!control)onClose()}}>
 <header className="viewer-header"><span>{bot.name}’s computer</span><div className="flex items-center gap-2"><button className="icon-button" title="Save screenshot" aria-label="Save screenshot" disabled={!ready||capturing} onClick={()=>{setCapturing(true);void operate('capture').catch(e=>setLocalError(e.message)).finally(()=>setCapturing(false))}}>{capturing?<LoadingIndicator/>:<Icon name="camera"/>}</button><button className="icon-button" aria-label="Back to chat" onClick={onClose}><Icon name="close"/></button></div></header>
 {(error||localError)&&<p className="viewer-error" role="alert">{localError||error}</p>}
 <div className="desktop-viewport" aria-label="Remote desktop">
 {control?<><LiveDesktop id={control.id} epoch={control.epoch} paused={typing||showPaste} onReady={()=>setConnected(true)} onDisconnect={message=>{release();setLocalError(message)}}/>{!connected&&<div className="viewer-connecting" role="status"><LoadingLabel>Connecting to your computer…</LoadingLabel></div>}</>:frame&&ready?<img src={frame} alt={`${bot.name}'s live desktop`} draggable={false}/>:<div className="viewer-loading" role="status">{!error&&!localError&&!unavailable?<LoadingIndicator size={32}/>:<Icon name="screen" size={32}/>}<p>{error||localError?'Couldn’t open this computer.':unavailable?'Computer unavailable. Return to chat to review its status.':ready?'Connecting to the screen…':'Opening the computer…'}</p>{!error&&!localError&&!unavailable&&<span>This usually takes a few seconds.</span>}</div>}
 </div>
 <footer className="viewer-footer"><span className="viewer-control-status" role="status"><Icon name={connected?'screen':'eye'} size={16}/>{connected?'You have control':control?'Connecting':'Watching'}</span><button className="button viewer-control-action" disabled={!ready||pending} onClick={()=>{if(control)release();else void takeControl()}}>{pending?<LoadingLabel>Taking control…</LoadingLabel>:control?'Stop controlling':'Take control'}</button>{connected&&<button className="icon-button" aria-label="Paste text" onClick={()=>setShowPaste(!showPaste)}><Icon name="type"/></button>}</footer>
 {showPaste&&connected&&<form className="viewer-paste" onSubmit={e=>{e.preventDefault();void typePaste()}}><input aria-label="Text to type on desktop" placeholder="Text to type" maxLength={8000} value={paste} onChange={e=>setPaste(e.target.value)} disabled={typing} autoFocus/><button className="button" disabled={typing||!paste}>{typing?<LoadingLabel>Typing…</LoadingLabel>:'Type'}</button></form>}
 </dialog>
}
