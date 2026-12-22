import { useEffect, useRef, useId } from 'react'
import type { ReactNode } from 'react'
import {Icon} from './icons'
export {Icon} from './icons'
export function Logo(){return <a href="/" className="brand-lockup" aria-label="LottaBots home"><img src="/assets/brand/pixel-bot-logo.svg" alt="" width="24" height="24"/><span>LottaBots</span></a>}
export function Modal({title,subtitle,children,onClose,leadingAction,className=''}:{title:string;subtitle?:string;children:ReactNode;onClose:()=>void;leadingAction?:ReactNode;className?:string}){
 const ref=useRef<HTMLDialogElement>(null),titleId=useId()
 useEffect(()=>{const dialog=ref.current,previous=document.activeElement;dialog?.showModal();return()=>{dialog?.close();if(previous instanceof HTMLElement&&previous.isConnected)previous.focus()}},[])
 return <dialog ref={ref} className={`modal ${className}`} aria-labelledby={titleId} onCancel={e=>{if(e.target!==e.currentTarget)return;e.preventDefault();onClose()}} onClick={e=>{if(e.target===e.currentTarget)onClose()}}><div className="flex items-start justify-between gap-6 border-b border-line p-6"><div className="modal-title-group">{leadingAction}<div className="flex flex-col gap-2"><h2 id={titleId} className="text-2xl font-brand">{title}</h2>{subtitle&&<p className="text-sm text-muted">{subtitle}</p>}</div></div><button className="icon-button" aria-label="Close dialog" onClick={onClose}><Icon name="close"/></button></div><div className="p-6">{children}</div></dialog>
}
export {Avatar} from './avatar'
