import type {ReactNode} from 'react'
import {Plus,Settings} from 'lucide-react'
import {Avatar,Logo} from './ui'
import './empty-workspace.css'

type Props={accountName:string;onCreate:()=>void;onSettings:()=>void;collaboration?:ReactNode}

export function EmptyWorkspace({accountName,onCreate,onSettings,collaboration}:Props){
 const initial=Array.from(accountName.trim())[0]?.toLocaleUpperCase()||'U'
 return <div className="empty-workspace-shell">
  <header className="empty-workspace-header">
   <Logo/>
   <button type="button" className="empty-workspace-control" aria-label={`${accountName} settings`} title="Settings" onClick={onSettings}>
    <span className="empty-workspace-initial" aria-hidden="true">{initial}</span><Settings size={20} aria-hidden="true"/>
   </button>
  </header>
  <main className="empty-workspace-content">
   <div className="empty-workspace-welcome">
    <Avatar name="Your first bot" decorative config={{version:1,shape:1,color:1,face:0,accessory:0,shaded:false}}/>
    <h1>Create your first bot</h1>
    <p>A place for its chats, files, and tools.<br/>Start with a bot and give it something to do.</p>
    <button type="button" className="button primary empty-workspace-create" onClick={onCreate}><Plus size={20} aria-hidden="true"/>Create a bot</button>
    {collaboration&&<div className="empty-workspace-collaboration">{collaboration}</div>}
   </div>
  </main>
 </div>
}
