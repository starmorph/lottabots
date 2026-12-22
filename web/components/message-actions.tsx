import {LoadingIndicator} from './loading'
import {useEffect,useId,useRef,useState} from 'react'
import {useMutation,useQueryClient} from '@tanstack/react-query'
import type {Chat,Workspace} from '../lib/api'
import {usePrivateSession} from './private-session'
import {Icon} from './ui'

import {QUICK_REACTIONS} from '../../shared/contracts/reactions'

export function MessageActions({botId,chat,onReply}:{botId:string;chat:Chat;onReply:(chat:Chat)=>void}){
 const {scope}=usePrivateSession(),client=useQueryClient(),id=useId(),popover=useRef<HTMLDivElement>(null)
 const [open,setOpen]=useState(false)
 const [customEmoji,setCustomEmoji]=useState('')
 const [customOpen,setCustomOpen]=useState(false)
 const customInput=useRef<HTMLInputElement>(null)
 const [copyState,setCopyState]=useState<'idle'|'copying'|'copied'|'error'>('idle')
 const reactions=chat.reactions||[]
 const reaction=useMutation({
  mutationFn:({emoji,active}:{emoji:string;active:boolean})=>scope.json<Chat>(`/api/bots/${botId}/messages/${chat.id}/reactions`,{emoji,active}),
  onSuccess:async updated=>{
   await client.cancelQueries({queryKey:['workspace']});scope.assertActive()
   client.setQueryData<Workspace>(['workspace'],data=>data?{...data,bots:data.bots.map(bot=>bot.id===botId?{...bot,chats:bot.chats.map(message=>message.id===chat.id?{...message,reactions:updated.reactions||[]}:message)}:bot)}:data)
   await client.invalidateQueries({queryKey:['workspace']})
  },
 })
 useEffect(()=>{
  if(!open||!popover.current)return
  const rect=popover.current.getBoundingClientRect()
  popover.current.style.top=`${Math.max(12,Math.min(rect.top,innerHeight-rect.height-12))}px`
 },[open,customOpen])
 useEffect(()=>{
  if(!open)return
  const dismiss=(event:Event)=>{if(!(event.target instanceof Node)||!popover.current?.contains(event.target))popover.current?.hidePopover()}
  window.addEventListener('scroll',dismiss,true);window.addEventListener('resize',dismiss)
  return()=>{window.removeEventListener('scroll',dismiss,true);window.removeEventListener('resize',dismiss)}
 },[open])
 useEffect(()=>{
  if(copyState!=='copied')return
  const timer=window.setTimeout(()=>setCopyState('idle'),2000)
  return()=>window.clearTimeout(timer)
 },[copyState])
 async function copyMessage(){
  setCopyState('copying')
  try{await navigator.clipboard.writeText(chat.content);setCopyState('copied')}
  catch{setCopyState('error')}
 }
 function choose(emoji:string){if(reaction.isPending)return;popover.current?.hidePopover();reaction.mutate({emoji,active:!reactions.includes(emoji)})}
 return <div className="message-feedback">
  {!!reactions.length&&<div className="message-reactions" aria-label="Your reactions">{reactions.map(emoji=><button type="button" key={emoji} aria-label={`Remove ${emoji} reaction`} aria-pressed="true" disabled={reaction.isPending} onClick={()=>choose(emoji)}>{emoji}</button>)}</div>}
  <div className="message-actions" role="group" aria-label="Message actions">
   <button type="button" className="message-action" aria-label="Add reaction" title="Add reaction" disabled={reaction.isPending} popoverTarget={id} onClick={event=>{
    reaction.reset();setCustomOpen(false);setCustomEmoji('')
    const rect=event.currentTarget.getBoundingClientRect(),width=Math.min(344,innerWidth-24),height=180,top=rect.bottom+8+height<=innerHeight-12?rect.bottom+8:rect.top-height-8
    if(popover.current){popover.current.style.width=`${width}px`;popover.current.style.left=`${Math.max(12,Math.min(rect.left,innerWidth-width-12))}px`;popover.current.style.top=`${Math.max(12,top)}px`}
   }}>{reaction.isPending?<LoadingIndicator/>:<Icon name="reaction" size={16}/>}</button>
   <button type="button" className="message-action" aria-label="Reply to message" title="Reply" onClick={()=>onReply(chat)}><Icon name="reply" size={16}/></button>
   <button type="button" className="message-action" aria-label={copyState==='copied'?'Message copied':'Copy message'} title={copyState==='copied'?'Copied!':'Copy message'} disabled={copyState==='copying'} onClick={()=>void copyMessage()}><Icon name={copyState==='copied'?'check':'copy'} size={16}/></button>
  </div>
  <div ref={popover} id={id} popover="auto" className="reaction-picker" role="dialog" aria-label="Choose a reaction" onToggle={event=>setOpen(event.newState==='open')}>
   <div className="quick-reactions">{QUICK_REACTIONS.map(({emoji,label},index)=><button type="button" key={emoji} className="quick-reaction" aria-label={label} aria-pressed={reactions.includes(emoji)} autoFocus={index===0} disabled={reaction.isPending} onClick={()=>choose(emoji)}>{emoji}</button>)}
    <button type="button" className="quick-reaction" aria-label="Choose another emoji" aria-expanded={customOpen} onClick={()=>{setCustomOpen(true);requestAnimationFrame(()=>customInput.current?.focus())}}><Icon name="reaction" size={24}/><span className="reaction-plus">+</span></button>
   </div>
   {customOpen&&<form className="custom-reaction" onSubmit={event=>{event.preventDefault();if(customEmoji.trim())choose(customEmoji.trim())}}>
    <label htmlFor={`${id}-emoji`}>Choose one emoji</label>
    <div><input ref={customInput} id={`${id}-emoji`} value={customEmoji} onChange={event=>setCustomEmoji(event.target.value)} maxLength={64} autoComplete="off" placeholder="Emoji"/><button type="submit" disabled={reaction.isPending||!customEmoji.trim()}>React</button></div>
   </form>}
  </div>
  {reaction.isPending&&<span className="sr-only" role="status">Saving reaction</span>}
  <span className="sr-only" role="status">{copyState==='copied'?'Message copied to clipboard.':''}</span>
  {(reaction.error||copyState==='error')&&<div className="reaction-error" role="alert">
   {reaction.error&&<p>Reaction could not be saved. Check it before trying again.</p>}
   {copyState==='error'&&<p>Message could not be copied. Try again or select the text to copy it.</p>}
  </div>}
 </div>
}
