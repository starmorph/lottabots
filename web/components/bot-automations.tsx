import {repairInterval} from '../lib/live-queries';
import {useState} from 'react'
import {useQuery} from '@tanstack/react-query'
import {Webhook,Plus,Copy,KeyRound} from 'lucide-react'
import type {WorkspaceControls} from '../../shared/contracts/workspace-controls.ts'
import type {PublicEventTrigger} from '../../shared/contracts/event-trigger.ts'
import {usePrivateSession} from './private-session'
import {useWorkspaceMutation} from './workspace-tools-api'
import {ListGroup,ListRow} from './settings-list'
import {LoadingLabel} from './loading'

const EVENT_TYPE=/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/

export function BotAutomations({bot}:{bot:{id:string;name:string}}){
 const {scope}=usePrivateSession()
 const query=useQuery({
  queryKey:['workspace-controls',bot.id],
  queryFn:()=>scope.json<WorkspaceControls>(`/api/bots/${bot.id}/workspace-tools`),
  refetchInterval:()=>repairInterval(scope,5000),
 })
 return <>
  <div className="bot-settings-section-heading"><h3>Automations</h3><p>Start {bot.name} when another service sends an event.</p></div>
  {query.isPending&&<p role="status" className="text-sm text-muted"><LoadingLabel>Loading automations…</LoadingLabel></p>}
  {query.error&&<p role="alert" className="error">{query.error.message}</p>}
  {query.data&&<EventTriggers bot={bot} triggers={query.data.triggers} routines={query.data.eventRoutines??[]}/>}
  <p className="text-xs text-muted">Scheduled routines are listed in {bot.name}’s Schedule panel beside the chat.</p>
 </>
}

function EventTriggers({bot,triggers,routines}:{bot:{id:string;name:string};triggers:PublicEventTrigger[];routines:WorkspaceControls['eventRoutines']}){
 const create=useWorkspaceMutation()
 const configure=useWorkspaceMutation<{trigger:PublicEventTrigger;token?:string}>()
 const [creating,setCreating]=useState(false)
 const [name,setName]=useState(''),[prompt,setPrompt]=useState(''),[eventType,setEventType]=useState('issue-created')
 const valid=name.trim()!==''&&prompt.trim()!==''&&EVENT_TYPE.test(eventType)
 return <>
  <ListGroup title={triggers.length===1?'1 event trigger':`${triggers.length} event triggers`} action={<button type="button" className="button small" disabled={creating} onClick={()=>setCreating(true)}><Plus size={14} aria-hidden="true"/>New event trigger</button>}>
   {triggers.map(trigger=>{
    const routine=routines.find(item=>item.id===trigger.routineId)
    const active=trigger.enabled&&routine?.enabled===true
    const needsSecret=!trigger.hasSecret||trigger.expiresAt<=Date.now()
    const update=(enabled:boolean,rotate=false)=>configure.mutate({path:`/api/bots/${bot.id}/event-triggers/${trigger.id}`,body:{version:trigger.version,enabled,rotate,manageRoutine:true},receipt:false})
    const waiting=trigger.pendingCount?` · ${trigger.pendingCount} waiting`:''
    const queue=trigger.queueReason==='hourly_limit'?' · waiting for the hourly limit':trigger.queueReason&&trigger.queueReason!=='bot_busy'?' · waiting for the bot to be ready':''
    return <ListRow key={trigger.id} icon={Webhook} title={routine?.name??trigger.eventType}
     status={{label:active?'On':trigger.hasSecret?'Off':'Not connected',active}}
     meta={<><code>{trigger.eventType}</code> · up to {trigger.maxPerHour} runs/hour{waiting}{queue}{trigger.hasSecret?` · secret expires ${new Date(trigger.expiresAt).toLocaleDateString()}`:''}</>}>
     {trigger.hasSecret&&<button type="button" className="icon-button" title="Replace secret" aria-label="Replace secret" disabled={configure.isPending} onClick={()=>update(active,true)}><KeyRound size={15} aria-hidden="true"/></button>}
     <button type="button" className="button small" disabled={configure.isPending} onClick={()=>update(!active,!active&&needsSecret)}>{active?'Turn off':needsSecret?'Set up':'Turn on'}</button>
    </ListRow>
   })}
   {!triggers.length&&!creating&&<p className="list-empty">No event triggers yet. Create one, then connect your service with its URL and secret.</p>}
  </ListGroup>
  {configure.data?.token&&<article className="workspace-tool-card">
   <strong>Copy this secret now</strong>
   <p>It will not be shown again. Generating a new secret invalidates the previous one. Keep it out of bot chats.</p>
   <label className="field">Webhook URL<input readOnly value={`${window.location.origin}/workspaces/hooks/${configure.data.trigger.id}`}/></label>
   <label className="field">Authorization header<input readOnly type="password" value={`Bearer ${configure.data.token}`} onFocus={event=>event.target.select()}/></label>
   <div className="workspace-tool-actions"><button type="button" className="button small" onClick={()=>{if(configure.data?.token)void navigator.clipboard.writeText(`Bearer ${configure.data.token}`)}}><Copy size={14} aria-hidden="true"/>Copy authorization header</button></div>
   <p>Send a JSON POST with a unique <code>X-Delivery-ID</code> header and fields <code>type</code> matching this trigger and <code>sentAt</code> as a current ISO timestamp. Reuse the same ID and exact body when checking delivery after a lost response. Accepted delivery does not mean the task succeeded.</p>
  </article>}
  {creating&&<ListGroup title="New event trigger"><div className="settings-form">
   <div className="settings-form-row">
    <label className="field">Name<input maxLength={100} value={name} placeholder="Triage new issues" onChange={event=>setName(event.target.value)}/></label>
    <label className="field">Event type<input maxLength={100} value={eventType} aria-invalid={!EVENT_TYPE.test(eventType)||undefined} onChange={event=>setEventType(event.target.value)}/></label>
   </div>
   <label className="field">Instructions<textarea rows={4} maxLength={6000} value={prompt} placeholder={`What should ${bot.name} do when this event arrives?`} onChange={event=>setPrompt(event.target.value)}/></label>
   <div className="settings-save-bar">
    <button type="button" className="button small" disabled={create.isPending} onClick={()=>setCreating(false)}>Cancel</button>
    <button type="button" className="button small primary" disabled={!valid||create.isPending} onClick={()=>{if(valid)create.mutate({path:`/api/bots/${bot.id}/create-event-routine`,body:{name,prompt,eventType,maxPerHour:10}},{onSuccess:()=>{setCreating(false);setName('');setPrompt('')}})}}>{create.isPending?<LoadingLabel>Creating…</LoadingLabel>:'Create trigger'}</button>
   </div>
  </div></ListGroup>}
  {(create.error||configure.error)&&<p role="alert" className="error">{(create.error||configure.error)?.message}</p>}
  {create.isSuccess&&!creating&&<p role="status" className="text-sm text-muted">Event trigger created. Choose Set up to get its URL and secret.</p>}
 </>
}
