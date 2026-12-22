import {useState} from 'react'
import {useQuery} from '@tanstack/react-query'
import {TeamInvitations,useInvitations} from './team-invitations'
import {Users,Bell,ChevronLeft,LogOut,Palette,Sparkles,BookOpen,FolderOpen,Plug,type LucideIcon} from 'lucide-react'
import {Modal} from './ui'
import {usePrivateSession} from './private-session'
import {AppearanceSettings} from './appearance-settings'
import {NotificationSettings} from './notification-settings'
import {WorkspaceModelSettings} from './model-settings'
import {HubLibrary} from './workspace-library'
import {ProjectDrives} from './project-drives'
import {ConnectionsPanel} from '../features/connections'
import type {ConnectionSetupTarget} from '../features/connections/contracts'
import type {Workspace} from '../lib/api'
import './settings-dialog.css'

export type SettingsSection='appearance'|'notifications'|'library'|'drives'|'connections'|'models'|'invitations'
const groups:{label:string;items:{id:SettingsSection;label:string;icon:LucideIcon}[]}[]=[
 {label:'You',items:[
  {id:'appearance',label:'Appearance',icon:Palette},
  {id:'notifications',label:'Notifications',icon:Bell},
 ]},
 {label:'Hub · shared by all bots',items:[
  {id:'library',label:'Library',icon:BookOpen},
  {id:'drives',label:'Project drives',icon:FolderOpen},
  {id:'connections',label:'Connections',icon:Plug},
  {id:'invitations',label:'Team invitations',icon:Users},
  {id:'models',label:'AI defaults',icon:Sparkles},
 ]},
]
const sections=groups.flatMap(group=>group.items)

export function SettingsDialog({accountName,onClose,onLogout,onAuthRequired,initialSection,connectionsTarget}:{accountName:string;onClose:()=>void;onLogout:()=>void;onAuthRequired?:()=>void;initialSection?:SettingsSection;connectionsTarget?:ConnectionSetupTarget}){
 const {scope}=usePrivateSession()
 const invites=useInvitations()
 const [section,setSection]=useState<SettingsSection>(initialSection??'appearance')
 // Phones show the menu and one section at a time; a deep link opens straight into its section.
 const [view,setView]=useState<'menu'|'section'>(initialSection?'section':'menu')
 const workspace=useQuery({queryKey:['workspace'],queryFn:()=>scope.json<Workspace>('/api/state'),enabled:section==='library'||section==='drives'||section==='connections'})
 const bots=workspace.data?.bots??[]
 return <Modal title="Settings" className="workspace-settings-dialog" onClose={onClose} leadingAction={view==='section'&&<button type="button" className="icon-button workspace-settings-back" aria-label="Back to all settings" onClick={()=>setView('menu')}><ChevronLeft size={20} aria-hidden="true"/></button>}>
  <div className="workspace-settings-layout" data-view={view}>
   <div className="workspace-settings-sidebar">
    <div className="workspace-settings-groups">{groups.map(group=><div key={group.label} className="workspace-settings-group">
     <p className="workspace-settings-group-label">{group.label}</p>
     <nav aria-label={group.label}>{group.items.filter(item=>item.id!=='invitations'||invites.data?.owner).map(({id,label,icon:Icon})=><button key={id} type="button" aria-current={section===id?'page':undefined} onClick={()=>{setSection(id);setView('section')}}><Icon size={17} aria-hidden="true"/>{label}</button>)}</nav>
    </div>)}</div>
    <div className="workspace-settings-account"><p>{accountName}</p><button type="button" onClick={onLogout}><LogOut size={17} aria-hidden="true"/>Sign out</button></div>
   </div>
   <section className="workspace-settings-content" aria-labelledby="settings-section-title">
    <h3 id="settings-section-title">{sections.find(item=>item.id===section)?.label}</h3>
    {section==='appearance'&&<AppearanceSettings/>}
    {section==='notifications'&&<NotificationSettings/>}
    {(section==='library'||section==='drives'||section==='connections')&&workspace.isError&&<p role="alert" className="error">{workspace.error.message}</p>}
    {section==='library'&&workspace.data&&<HubLibrary bots={bots}/>}
    {section==='drives'&&workspace.data&&<ProjectDrives bots={bots}/>}
    {section==='connections'&&workspace.data&&<ConnectionsPanel embedded bots={bots} setupTarget={connectionsTarget} onAuthRequired={onAuthRequired}/>}
    {section==='invitations'&&invites.data?.owner&&<TeamInvitations/>}
    {section==='models'&&<WorkspaceModelSettings/>}
   </section>
  </div>
 </Modal>
}
