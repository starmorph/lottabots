import {defaultAvatar} from '../../shared/contracts/avatar.ts'
import {avatarIndicator} from './avatar-parts'
import type {MultiplayerBot,MultiplayerThreadSummary} from '../../shared/contracts/multiplayer.ts'
import {BotConversationRows} from '../features/multiplayer/BotConversationRows'
import {SharedBotRows} from '../features/multiplayer/SharedBotRows'
import type {MultiplayerView} from '../features/multiplayer/MultiplayerSidebar'
import {visibleSharedBots} from '../features/multiplayer/presentation'
import {SharedBotBadge} from '../features/multiplayer/SharedBotBadge'
import {useLayoutEffect,useRef,useState} from 'react'
import type {DragEvent,KeyboardEvent} from 'react'
import {useMutation,useQueryClient} from '@tanstack/react-query'
import {ArrowDown,ArrowUp,BellDot,ChevronRight,Copy,Eye,EyeOff,FolderInput,Pin,PinOff,SquarePen,Trash2,UsersRound} from 'lucide-react'
import {useAvatarState} from '../lib/use-avatar-state'
import {useCollapsedSections} from '../lib/collapsed-sections'
import type {Bot,Workspace,Task} from '../lib/api'
import {usePrivateApi,usePrivateSession} from './private-session'
import {sameSidebarGroup,sortSidebarBots} from '../../shared/contracts/bot-sidebar'
import {applySidebarMove,sidebarDropBefore,sidebarMoveChangesOrder} from '../lib/sidebar-drop'
import type {SidebarMove} from '../lib/sidebar-drop'
import {Avatar,Icon,Modal} from './ui'
import {LoadingLabel} from './loading'
import {SelectField} from './select-field'
import {botModelDisplay} from '../lib/bot-model'
import {modelLabel,INTENSITY_LABELS} from '../../shared/contracts/model-options.ts'
import {PROVIDER_LABELS} from './provider-logo'
import './bot-sidebar.css'

type Menu={botId:string;x:number;y:number;trigger:HTMLElement}
type Edit={botId:string;kind:'rename'|'section'|'delete'}
type Group={key:string;label:string;heading:string;pinned:boolean;section:string;bots:Bot[]}
type DropTarget={groupKey:string;beforeId:string|null}
const DRAG_TYPE='application/x-render-bot'
export function BotSidebar({bots:serverBots,selected,filter,compact=false,interactive=true,onSelect,onDeleted,sharedBots=[],joinedBots=[],threads=[],sharedSelection=null,onSelectShared,onAccess}:{joinedBots?:MultiplayerBot[];threads?:MultiplayerThreadSummary[];sharedSelection?:MultiplayerView|null;onSelectShared?:(view:MultiplayerView)=>void;sharedBots?:MultiplayerBot[];onAccess?:(id:string)=>void;bots:Bot[];selected:string;filter:string;compact?:boolean;interactive?:boolean;onSelect:(id:string)=>void;onDeleted:(id:string)=>void}){
 const api=usePrivateApi(),client=useQueryClient(),{scope}=usePrivateSession()
 const [menu,setMenu]=useState<Menu|null>(null),[edit,setEdit]=useState<Edit|null>(null),[hidden,setHidden]=useState(false),[notice,setNotice]=useState(''),[scrolled,setScrolled]=useState(false)
 const {collapsed,toggle}=useCollapsedSections(`render-bots-sections:${scope.key}`)
 const [dragging,setDragging]=useState<string|null>(null),dragId=useRef<string|null>(null),[target,setTarget]=useState<DropTarget|null>(null)
 const [pendingMove,setPendingMove]=useState<SidebarMove|null>(null)
 const bots=pendingMove?applySidebarMove(serverBots,pendingMove):serverBots
 const update=useMutation({
  mutationFn:({id,patch}:{id:string;patch:Record<string,unknown>;move?:SidebarMove})=>api<Bot>(`/api/bots/${id}/sidebar`,patch),
  onSuccess:async(_bot,{move})=>{
   if(move){
    await client.cancelQueries({queryKey:['workspace'],exact:true});scope.assertActive()
    // Commit the confirmed placement before removing the overlay, even if refresh fails.
    client.setQueryData<Workspace>(['workspace'],current=>current?{...current,bots:applySidebarMove(current.bots,move)}:current)
   }
   await client.invalidateQueries({queryKey:['workspace']})
  },
  onError:error=>setNotice(error.message),
  onSettled:()=>setPendingMove(null),
 })
 function change(id:string,patch:Record<string,unknown>,move?:SidebarMove){setNotice('');if(move)setPendingMove(move);update.mutate({id,patch,move})}
 function open(botId:string,trigger:HTMLElement,x?:number,y?:number){const rect=trigger.getBoundingClientRect();setNotice('');setMenu({botId,trigger,x:x??rect.right,y:y??rect.bottom})}
 function finishDrag(){dragId.current=null;setDragging(null);setTarget(null)}
 function destination(event:DragEvent<HTMLElement>,group:Group):DropTarget|null{
  const id=dragId.current;if(!id)return null
  const rows=Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-sidebar-bot]'),element=>{
   const rect=element.getBoundingClientRect()
   return {id:element.dataset.sidebarBot??'',top:rect.top,bottom:rect.bottom}
  })
  const beforeId=sidebarDropBefore(rows,event.clientY,id)
  if(group.bots.some(bot=>bot.id===id)&&!sidebarMoveChangesOrder(group.bots.map(bot=>bot.id),id,beforeId))return null
  return {groupKey:group.key,beforeId}
 }
 function over(event:DragEvent<HTMLElement>,group:Group){
  if(!dragId.current||update.isPending)return
  event.preventDefault();event.stopPropagation();event.dataTransfer.dropEffect='move'
  const next=destination(event,group)
  setTarget(previous=>previous?.groupKey===next?.groupKey&&previous?.beforeId===next?.beforeId?previous:next)
 }
 function move(id:string,group:Pick<Group,'pinned'|'section'>,beforeId:string|null){const patch={pinned:group.pinned,section:group.section,beforeId};change(id,patch,{id,...patch})}
 function drop(event:DragEvent<HTMLElement>,group:Group){
  const id=dragId.current;if(!id||update.isPending)return
  event.preventDefault();event.stopPropagation()
  const next=destination(event,group)
  if(next)move(id,group,next.beforeId)
  finishDrag()
 }
 const tasks=bots.flatMap(bot=>bot.tasks)
 const matches=bots.filter(bot=>compact||bot.name.toLowerCase().includes(filter.toLowerCase()))
 const visible=matches.filter(bot=>!bot.sidebar?.hidden||bot.deletingAt)
 const visibleJoined=onSelectShared?visibleSharedBots(joinedBots,compact?'':filter,threads):[]
 const pinned=visible.filter(bot=>bot.sidebar?.pinned&&!bot.deletingAt)
 const ordinary=visible.filter(bot=>!bot.sidebar?.pinned||bot.deletingAt)
 const sections=[...new Set(bots.filter(bot=>!bot.sidebar?.hidden&&(!bot.sidebar?.pinned||bot.deletingAt)).map(bot=>bot.sidebar?.section||'').filter(Boolean))]
 const groups:Group[]=[
  {key:'pinned',label:'Pinned',heading:'Pinned',pinned:true,section:'',bots:sortSidebarBots(pinned)},
  {key:'section:',label:'Bots',heading:'',pinned:false,section:'',bots:sortSidebarBots(ordinary.filter(bot=>!bot.sidebar?.section))},
  ...sections.map(section=>({key:`section:${section}`,label:section,heading:section,pinned:false,section,bots:sortSidebarBots(ordinary.filter(bot=>bot.sidebar?.section===section))})),
 ]
 const shownGroups=groups.filter(group=>group.bots.length||group.key==='section:'&&(!compact||visibleJoined.length))
 // The unsectioned group only needs its own header once something else shares the list.
 const unsectioned=shownGroups.find(group=>group.key==='section:')
 if(unsectioned&&shownGroups.length>1)unsectioned.heading='Other bots'
 // The "Bots" title collapses the whole list; a search still reveals every match.
 const listClosed=!compact&&!filter&&collapsed.has('bots')
 const menuBot=bots.find(bot=>bot.id===menu?.botId),editBot=bots.find(bot=>bot.id===edit?.botId)
 const menuPeers=menuBot?sortSidebarBots(bots.filter(bot=>!bot.sidebar?.hidden&&!bot.deletingAt&&sameSidebarGroup(bot.sidebar??{},menuBot.sidebar??{}))):[]
 const menuIndex=menuPeers.findIndex(bot=>bot.id===menuBot?.id)
 function reorder(direction:-1|1){
  if(!menuBot)return
  move(menuBot.id,{pinned:!!menuBot.sidebar?.pinned,section:menuBot.sidebar?.section||''},(direction===-1?menuPeers[menuIndex-1]?.id:menuPeers[menuIndex+2]?.id)??null)
  setMenu(null)
 }
 const activeThread=sharedSelection?.kind==='thread'?threads.find(thread=>thread.id===sharedSelection.id):undefined
 const threadOwnerId=activeThread&&(bots.some(item=>item.id===activeThread.sourceBot?.id)?activeThread.sourceBot?.id:bots.some(item=>item.id===activeThread.bot.id)?activeThread.bot.id:undefined)
 const rows=(items:Bot[],group?:Group)=>items.map(bot=>{
  const active=selected===bot.id||sharedSelection?.kind==='bot'&&sharedSelection.id===bot.id||threadOwnerId===bot.id
  const last=bot.chats.filter(chat=>chat.kind!=='system').at(-1)
  const {running,configured}=botModelDisplay(bot),shown=running??configured
  const modelDescription=shown?`${running?'Current task model':'Model'}: ${modelLabel(shown)} · ${PROVIDER_LABELS[shown.provider]}${shown.intensity?` · ${INTENSITY_LABELS[shown.intensity]} intensity`:''}`:'Model unavailable'
  const indicator=target?.groupKey===group?.key&&(target?.beforeId===bot.id?' drop-before':target?.beforeId===null&&group?.bots.filter(peer=>peer.id!==dragging).at(-1)?.id===bot.id?' drop-after':'')||''
  return <div key={bot.id} className="bot-sidebar-item"><div data-sidebar-bot={bot.deletingAt?undefined:bot.id} className={`bot-row-wrap${active?' selected':''}${menu?.botId===bot.id?' menu-open':''}${dragging===bot.id?' dragging':''}${indicator}`}
   draggable={!!group&&!bot.deletingAt&&!update.isPending}
   onDragStart={event=>{if(!group||bot.deletingAt||update.isPending){event.preventDefault();return}dragId.current=bot.id;setDragging(bot.id);setTarget(null);setMenu(null);event.dataTransfer.effectAllowed='move';event.dataTransfer.setData(DRAG_TYPE,bot.id);event.dataTransfer.setData('text/plain',bot.id)}}
   onDragEnd={finishDrag}
   onContextMenu={event=>{event.preventDefault();open(bot.id,event.currentTarget.querySelector<HTMLButtonElement>('.bot-row')!,event.clientX,event.clientY)}}>
   <button className="bot-row" aria-label={bot.name} aria-description={modelDescription} title={`${bot.name} · ${modelDescription}`} aria-current={selected===bot.id?'page':undefined} onClick={()=>onSelect(bot.id)} onKeyDown={event=>{if(event.key==='ContextMenu'||event.shiftKey&&event.key==='F10'){event.preventDefault();open(bot.id,event.currentTarget)}}}>
    <span className="multiplayer-avatar"><SidebarAvatar bot={bot} tasks={tasks} interactive={interactive&&!menu&&!edit&&!dragging}/><SharedBotBadge bot={sharedBots.find(item=>item.id===bot.id)}/></span><span className="bot-row-copy"><span className="bot-row-name"><span className="truncate">{bot.name}</span><>{bot.sidebar?.pinned&&<Pin size={11} className="bot-row-pin" aria-label="Pinned"/>}</></span><span className="bot-row-preview text-sm text-muted truncate">{bot.deletingAt?'Deletion needs cleanup':last?.content.replace(/[#*`]/g,'')||'Start a conversation'}</span></span>{bot.sidebar?.unread&&<span className="bot-unread" style={{background:avatarIndicator((bot.avatar??defaultAvatar(bot.id)).color)}} role="img" aria-label="Unread messages"/>}
   </button>
   {!compact&&<button className="icon-button bot-row-more" aria-label={`Actions for ${bot.name}`} aria-haspopup="menu" aria-expanded={menu?.botId===bot.id} onClick={event=>open(bot.id,event.currentTarget)}><Icon name="more" size={16}/></button>}
  </div>
  {!compact&&active&&onSelectShared&&<BotConversationRows botId={bot.id} botName={bot.name} threads={threads} selected={sharedSelection?.kind==='thread'?sharedSelection.id:undefined} onSelect={id=>onSelectShared({kind:'thread',id})}/>}
  </div>
 })
 return <nav className={`bot-list${compact?' bot-list-compact':''}${dragging?' bot-list-dragging':''}${scrolled?' is-scrolled':''}`} aria-label="Bots" aria-busy={update.isPending} onScroll={event=>setScrolled(event.currentTarget.scrollTop>0)} onDragOver={event=>{if(dragId.current){event.dataTransfer.dropEffect='none';setTarget(null)}}} onDrop={finishDrag} onDragLeave={event=>{const rect=event.currentTarget.getBoundingClientRect();if(event.clientX<=rect.left||event.clientX>=rect.right||event.clientY<=rect.top||event.clientY>=rect.bottom)setTarget(null)}}>
  {!compact&&<h2 className="bot-list-label"><button className="bot-section-toggle" aria-expanded={!listClosed} onClick={()=>toggle('bots')}><ChevronRight size={12} className={listClosed?'':'section-expanded'}/><span>Bots</span>{listClosed&&visible.some(bot=>bot.sidebar?.unread)&&<span className="section-unread" aria-label="Unread messages" role="img"/>}</button></h2>}
  {!listClosed&&shownGroups.map(group=>{
   const custom=!!group.section,headed=!!group.heading
   const closed=headed&&!compact&&!filter&&collapsed.has(group.key)
   const active=target?.groupKey===group.key
   return <section className={`bot-group${custom?' bot-group-custom':''}${headed?' bot-group-headed':''}${active?' drop-group':''}${closed?' is-collapsed':''}`} key={group.key} aria-label={group.label} onDragEnter={event=>over(event,group)} onDragOver={event=>over(event,group)} onDrop={event=>drop(event,group)}>
    {!compact&&headed&&<h2><button className="bot-section-toggle" aria-expanded={!closed} onClick={()=>toggle(group.key)} title={group.heading}><ChevronRight size={12} className={closed?'':'section-expanded'}/><span className="truncate">{group.heading}</span>{closed&&group.bots.some(bot=>bot.sidebar?.unread)&&<span className="section-unread" aria-label="Unread messages" role="img"/>}</button></h2>}
    {!closed&&rows(group.bots,group)}
    {group.key==='section:'&&!closed&&onSelectShared&&<SharedBotRows bots={joinedBots} threads={threads} selected={threadOwnerId?null:sharedSelection} onSelect={onSelectShared} filter={compact?'':filter} compact={compact}/>}
    {!compact&&dragging&&!group.bots.length&&<div className="bot-drop-empty" aria-hidden="true"/>}
   </section>
  })}
  {!listClosed&&!visible.length&&!visibleJoined.length&&!compact&&<p className="empty-detail p-3">{filter?`No visible bots match “${filter}”.`:'No bots in your sidebar.'}</p>}
  {!compact&&!listClosed&&bots.some(bot=>bot.sidebar?.hidden&&!bot.deletingAt)&&<section className="bot-group hidden-bots"><button className="hidden-bots-toggle" aria-expanded={hidden} onClick={()=>setHidden(!hidden)}><EyeOff size={13}/>{hidden?'Hide hidden bots':'Show hidden bots'}<span>{bots.filter(bot=>bot.sidebar?.hidden&&!bot.deletingAt).length}</span></button>{hidden&&rows(matches.filter(bot=>bot.sidebar?.hidden&&!bot.deletingAt))}</section>}
  {notice&&<p className="sidebar-notice" role="status">{notice}</p>}
  {menu&&menuBot&&<SidebarMenu menu={menu} bot={menuBot} busy={update.isPending} canMoveUp={menuIndex>0} canMoveDown={menuIndex>=0&&menuIndex<menuPeers.length-1} onAccess={onAccess?()=>{setMenu(null);onAccess(menuBot.id)}:undefined} onReorder={reorder} onClose={()=>setMenu(null)} onChange={patch=>{setMenu(null);change(menuBot.id,patch)}} onEdit={kind=>{setMenu(null);setEdit({botId:menuBot.id,kind})}} onCopy={()=>{setMenu(null);void navigator.clipboard.writeText(menuBot.id).then(()=>setNotice('Conversation ID copied.'),()=>setNotice('Could not copy the conversation ID.'))}}/>}
  {edit&&editBot&&<SidebarDialog key={`${edit.botId}-${edit.kind}`} edit={edit} bot={editBot} bots={bots} onClose={()=>setEdit(null)} onDeleted={()=>{onDeleted(edit.botId);setEdit(null);if(selected===edit.botId){const next=bots.find(bot=>bot.id!==edit.botId&&!bot.sidebar?.hidden)||bots.find(bot=>bot.id!==edit.botId);if(next)onSelect(next.id)}}}/>}
 </nav>
}
function SidebarMenu({menu,bot,busy,canMoveUp,canMoveDown,onReorder,onClose,onChange,onEdit,onCopy,onAccess}:{onAccess?:()=>void;menu:Menu;bot:Bot;busy:boolean;canMoveUp:boolean;canMoveDown:boolean;onReorder:(direction:-1|1)=>void;onClose:()=>void;onChange:(patch:Record<string,unknown>)=>void;onEdit:(kind:Edit['kind'])=>void;onCopy:()=>void}){
 const ref=useRef<HTMLDivElement>(null)
 useLayoutEffect(()=>{
  const element=ref.current!;element.showPopover()
  const rect=element.getBoundingClientRect()
  element.style.left=`${Math.max(8,Math.min(menu.x,innerWidth-rect.width-8))}px`
  element.style.top=`${Math.max(8,Math.min(menu.y,innerHeight-rect.height-8))}px`
  element.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
  const dismiss=(event:Event)=>{if(event.target instanceof Node&&!element.contains(event.target))onClose()}
  window.addEventListener('resize',onClose);window.addEventListener('scroll',dismiss,true)
  return()=>{window.removeEventListener('resize',onClose);window.removeEventListener('scroll',dismiss,true);if(menu.trigger.isConnected)menu.trigger.focus({preventScroll:true})}
 // A new target repositions the menu without reopening it on every workspace poll.
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[menu])
 function keyboard(event:KeyboardEvent){
  if(event.key==='Escape'||event.key==='Tab'){if(event.key==='Escape')event.preventDefault();onClose();return}
  const items=Array.from(ref.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')),index=items.indexOf(document.activeElement as HTMLButtonElement)
  const next=event.key==='ArrowDown'?(index+1)%items.length:event.key==='ArrowUp'?(index-1+items.length)%items.length:event.key==='Home'?0:event.key==='End'?items.length-1:-1
  if(next>=0){event.preventDefault();items[next]?.focus()}
  else if(event.key.length===1&&!event.metaKey&&!event.ctrlKey){const item=[...items.slice(index+1),...items.slice(0,index+1)].find(item=>item.textContent?.toLowerCase().startsWith(event.key.toLowerCase()));if(item){event.preventDefault();item.focus()}}
 }
 return <div ref={ref} popover="auto" role="menu" aria-label={`Actions for ${bot.name}`} className="bot-context-menu" onKeyDown={keyboard} onToggle={event=>{if(event.newState==='closed')onClose()}} onContextMenu={event=>event.preventDefault()}>
  {!bot.deletingAt&&<><button role="menuitem" disabled={busy} onClick={()=>onChange({pinned:!bot.sidebar?.pinned})}>{bot.sidebar?.pinned?<PinOff/>:<Pin/>}{bot.sidebar?.pinned?'Unpin':'Pin'}</button>
  <button role="menuitem" disabled={busy||!canMoveUp} onClick={()=>onReorder(-1)}><ArrowUp/>Move up</button>
  <button role="menuitem" disabled={busy||!canMoveDown} onClick={()=>onReorder(1)}><ArrowDown/>Move down</button>
  <button role="menuitem" disabled={busy} onClick={()=>onEdit('section')}><FolderInput/>{bot.sidebar?.section?'Move to section':'Move to new section'}</button>
  <button role="menuitem" disabled={busy} onClick={()=>onChange({unread:!bot.sidebar?.unread})}><BellDot/>{bot.sidebar?.unread?'Mark as read':'Mark as unread'}</button>
  <div role="separator"/><button role="menuitem" disabled={busy} onClick={()=>onEdit('rename')}><SquarePen/>Rename bot</button><div role="separator"/>
  {onAccess&&<button role="menuitem" onClick={onAccess}><UsersRound/>Access &amp; collaboration</button>}
  <button role="menuitem" onClick={onCopy}><Copy/>Copy conversation ID</button><div role="separator"/>
  <button role="menuitem" disabled={busy} onClick={()=>onChange({hidden:!bot.sidebar?.hidden})}>{bot.sidebar?.hidden?<Eye/>:<EyeOff/>}{bot.sidebar?.hidden?'Show in sidebar':'Hide from sidebar'}</button></>}
  <button role="menuitem" className="destructive" disabled={busy} onClick={()=>onEdit('delete')}><Trash2/>{bot.deletingAt?'Finish deleting bot':'Delete'}</button>
 </div>
}
function SidebarDialog({edit,bot,bots,onClose,onDeleted}:{edit:Edit;bot:Bot;bots:Bot[];onClose:()=>void;onDeleted:()=>void}){
 const api=usePrivateApi(),client=useQueryClient(),[value,setValue]=useState(edit.kind==='rename'?bot.name:bot.sidebar?.section||''),[section,setSection]=useState(bot.sidebar?.section?`section:${bot.sidebar.section}`:'new'),[error,setError]=useState('')
 const sections=[...new Set(bots.map(bot=>bot.sidebar?.section).filter((section):section is string=>!!section))]
 const save=useMutation({mutationFn:()=>api(`/api/bots/${bot.id}/${edit.kind==='delete'?'delete':'sidebar'}`,edit.kind==='delete'?{}:edit.kind==='rename'?{name:value.trim()}:{section:section==='new'?value.trim():section.slice(8),pinned:false}),onSuccess:async()=>{await client.invalidateQueries({queryKey:['workspace']});if(edit.kind==='delete'){await client.cancelQueries({predicate:query=>query.queryKey[1]===bot.id});client.removeQueries({predicate:query=>query.queryKey[1]===bot.id});onDeleted()}else onClose()},onError:async error=>{setError(error.message);await client.invalidateQueries({queryKey:['workspace']})}})
 return <Modal title={edit.kind==='delete'?`Delete ${bot.name}?`:edit.kind==='rename'?'Rename bot':`Move ${bot.name}`} onClose={()=>{if(!save.isPending)onClose()}}>
  <form className="sidebar-form" onSubmit={event=>{event.preventDefault();setError('');save.mutate()}}>
   {edit.kind==='delete'?<><p>This cancels its work, terminates its sandboxes, and deletes its conversation, saved notes, installed skills, reminders, routines, and connection access.</p><p className="text-sm text-muted">Shared files and messages already sent to other bots remain. This cannot be undone.</p></>:edit.kind==='rename'?<label className="field">Bot name<input autoFocus required maxLength={40} value={value} onChange={event=>setValue(event.target.value)}/></label>:<><SelectField label="Section" value={section} onChange={value=>{setSection(value);if(value==='new')setValue('')}} options={[{value:'section:',label:'Bots (no section)'},...sections.map(name=>({value:`section:${name}`,label:name})),{value:'new',label:'New section…'}]}/>{section==='new'&&<label className="field">Section name<input required maxLength={40} value={value} onChange={event=>setValue(event.target.value)} placeholder="e.g. Product team"/></label>}</>}
   {error&&<p role="alert" className="error">{error}</p>}
   <div className="sidebar-form-actions"><button type="button" className="button" autoFocus={edit.kind==='delete'} disabled={save.isPending} onClick={onClose}>Cancel</button><button className={`button ${edit.kind==='delete'?'destructive':'primary'}`} disabled={save.isPending||(edit.kind==='rename'||edit.kind==='section'&&section==='new')&&!value.trim()}>{save.isPending?<LoadingLabel>{edit.kind==='delete'?'Cleaning up…':'Saving…'}</LoadingLabel>:edit.kind==='delete'?'Delete bot':edit.kind==='rename'?'Save name':'Move bot'}</button></div>
  </form>
 </Modal>
}

function SidebarAvatar({bot,tasks,interactive}:{bot:Bot;tasks:Task[];interactive:boolean}){
 const reaction=useAvatarState(bot,tasks)
 return <Avatar name={bot.name} botId={bot.id} config={bot.avatar} state={reaction.state} eventKey={reaction.key} interactive={interactive} activityMotion={interactive}/>
}
