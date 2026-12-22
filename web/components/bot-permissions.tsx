import {repairInterval} from '../lib/live-queries';
import {useState} from 'react'
import {createPortal} from 'react-dom'
import {useQuery} from '@tanstack/react-query'
import {Terminal,Monitor,Plug,BotMessageSquare,FolderOpen,Clock,Library,Plus,X,type LucideIcon} from 'lucide-react'
import {ACTION_CATEGORIES,type ActionCategory,type ActionPolicy,type ActionRequest} from '../../shared/contracts/action-review.ts'
import {buildActionPolicy,categoryDecisions,specificRules} from '../lib/action-policy-draft.ts'
import type {WorkspaceControls} from '../../shared/contracts/workspace-controls.ts'
import {usePrivateSession} from './private-session'
import {useWorkspaceMutation} from './workspace-tools-api'
import {ActionCards} from './action-cards'
import {SelectField} from './select-field'
import {ChoiceGroup,ListGroup,ListRow} from './settings-list'
import {LoadingLabel} from './loading'

const MAX_RULES=40
const categoryIcons:Record<ActionCategory,LucideIcon>={commands:Terminal,computer:Monitor,connectors:Plug,bot_setup:BotMessageSquare,files:FolderOpen,automation:Clock,library:Library}
const categoryCopy:Record<ActionCategory,{label:string;detail:string}>={
 commands:{label:'Commands',detail:'Shell commands and coding agents, including their network calls'},
 computer:{label:'Computer',detail:'Clicking and typing on the desktop'},
 connectors:{label:'App connections',detail:'Calls to GitHub, Slack and other connected apps'},
 bot_setup:{label:'Bot setup',detail:'Changing its own instructions, tools or skills'},
 files:{label:'Files',detail:'Creating and editing working files'},
 automation:{label:'Automation',detail:'Creating or changing routines and reminders'},
 library:{label:'Library',detail:'Publishing templates or skills to the Hub'},
}
const DECISIONS=[{value:'allow',label:'Allow'},{value:'ask',label:'Ask'},{value:'deny',label:'Deny'}] as const
const statusLabels:Record<ActionRequest['status'],string>={pending:'Pending',approved:'Approved',denied:'Denied',consumed:'Used'}

export function BotPermissions({bot,actionsSlot}:{bot:{id:string;name:string};actionsSlot?:HTMLElement|null}){
 const {scope}=usePrivateSession()
 const save=useWorkspaceMutation()
 const query=useQuery({
  queryKey:['workspace-controls',bot.id],
  queryFn:()=>scope.json<WorkspaceControls>(`/api/bots/${bot.id}/workspace-tools`),
  refetchInterval:()=>repairInterval(scope,5000),
 })
 return <>
  <div className="bot-settings-section-heading"><h3>Permissions</h3><p>What {bot.name} may do without asking you. Tools &amp; access still limits what it can use.</p></div>
  <ActionCards bot={bot}/>
  {query.isPending&&<p role="status" className="text-sm text-muted"><LoadingLabel>Loading permissions…</LoadingLabel></p>}
  {query.error&&<p role="alert" className="error">{query.error.message}</p>}
  {query.data&&<PolicyEditor actionsSlot={actionsSlot} key={query.data.policy.version} botId={bot.id} initial={query.data.policy} save={save}/>}
  {query.data&&query.data.approvals.length>0&&<details className="list-details">
   <summary>Recent decisions ({query.data.approvals.length})</summary>
   {query.data.approvals.map(request=><ListRow key={request.id} icon={categoryIcons[request.category]} title={request.tool} meta={`${request.expiresAt<=Date.now()&&request.status==='pending'?'Expired':statusLabels[request.status]} · ${new Date(request.createdAt).toLocaleString()}`}/>)}
  </details>}
 </>
}

function PolicyEditor({botId,initial,save,actionsSlot}:{botId:string;initial:ActionPolicy;save:ReturnType<typeof useWorkspaceMutation>;actionsSlot?:HTMLElement|null}){
 const [categories,setCategories]=useState(()=>categoryDecisions(initial))
 const [specific,setSpecific]=useState(()=>specificRules(initial))
 const [dirty,setDirty]=useState(false)
 const [draft,setDraft]=useState<{category:ActionCategory;tool:string;connectionId:string}|null>(null)
 const edit=(apply:()=>void)=>{apply();setDirty(true)}
 const selectorValid=(value:string)=>value===''||/^[a-zA-Z0-9_.:-]{1,100}$/.test(value)
 const draftValid=!!draft&&(draft.tool!==''||draft.connectionId!=='')&&selectorValid(draft.tool)&&selectorValid(draft.connectionId)
 const full=ACTION_CATEGORIES.length+specific.length>=MAX_RULES
 return <>
  <ListGroup title="By category">
   {ACTION_CATEGORIES.map(category=><ListRow key={category} icon={categoryIcons[category]} title={categoryCopy[category].label} meta={categoryCopy[category].detail}>
    <ChoiceGroup label={categoryCopy[category].label} value={categories[category]} options={DECISIONS} disabled={save.isPending} onChange={decision=>edit(()=>setCategories({...categories,[category]:decision}))}/>
   </ListRow>)}
  </ListGroup>
  <ListGroup title="Specific tools" action={<button type="button" className="button small" disabled={full||save.isPending||!!draft} onClick={()=>setDraft({category:'commands',tool:'',connectionId:''})}><Plus size={14} aria-hidden="true"/>Add rule</button>}>
   {specific.map((rule,index)=><ListRow key={`${rule.category}:${rule.tool??''}:${rule.connectionId??''}:${index}`} icon={categoryIcons[rule.category]} title={rule.tool??'Any tool'} meta={`${categoryCopy[rule.category].label}${rule.connectionId?` · connection ${rule.connectionId}`:''}`}>
    <ChoiceGroup label={`Decision for ${rule.tool??categoryCopy[rule.category].label}`} value={rule.decision} options={DECISIONS} disabled={save.isPending} onChange={decision=>edit(()=>setSpecific(specific.map((item,i)=>i===index?{...item,decision}:item)))}/>
    <button type="button" className="icon-button" aria-label={`Remove rule for ${rule.tool??categoryCopy[rule.category].label}`} disabled={save.isPending} onClick={()=>edit(()=>setSpecific(specific.filter((_,i)=>i!==index)))}><X size={16} aria-hidden="true"/></button>
   </ListRow>)}
   {draft&&<div className="settings-inline-form">
    <SelectField label="Category" value={draft.category} onChange={value=>setDraft({...draft,category:ACTION_CATEGORIES.find(item=>item===value)??'commands',connectionId:''})} options={ACTION_CATEGORIES.map(category=>{const Icon=categoryIcons[category];return {value:category,label:categoryCopy[category].label,icon:<Icon size={16} aria-hidden="true"/>}})}/>
    <input aria-label="Exact tool name" placeholder="Exact tool name" value={draft.tool} onChange={event=>setDraft({...draft,tool:event.target.value.trim()})}/>
    {draft.category==='connectors'&&<input aria-label="Connection ID" placeholder="Connection ID (optional)" value={draft.connectionId} onChange={event=>setDraft({...draft,connectionId:event.target.value.trim()})}/>}
    <button type="button" className="button small" onClick={()=>setDraft(null)}>Cancel</button>
    <button type="button" className="button small primary" disabled={!draftValid} onClick={()=>{if(!draftValid)return;edit(()=>setSpecific([...specific,{category:draft.category,decision:'ask',...(draft.tool?{tool:draft.tool}:{}),...(draft.connectionId?{connectionId:draft.connectionId}:{})}]));setDraft(null)}}>Add</button>
   </div>}
   {!specific.length&&!draft&&<p className="list-empty">No tool-specific rules. Add one to ask or deny a single tool. When rules overlap, the strictest wins.</p>}
  </ListGroup>
  {(()=>{const bar=<div className="settings-save-bar">
   <p role="status">{save.isPending?'Saving…':save.isSuccess&&!dirty?'Permissions saved.':dirty?'Unsaved changes.':''}</p>
   {dirty&&<button type="button" className="button small" disabled={save.isPending} onClick={()=>{setCategories(categoryDecisions(initial));setSpecific(specificRules(initial));setDirty(false)}}>Discard</button>}
   <button type="button" className="button small primary" disabled={!dirty||save.isPending} onClick={()=>save.mutate({path:`/api/bots/${botId}/action-policy`,body:buildActionPolicy(initial,categories,specific),receipt:false},{onSuccess:()=>setDirty(false)})}>{save.isPending?<LoadingLabel>Saving…</LoadingLabel>:'Save permissions'}</button>
  </div>
  // In Bot settings the bar replaces the dialog footer, so it stays put while the rules scroll.
  return actionsSlot?createPortal(bar,actionsSlot):bar})()}
  {save.error&&<p role="alert" className="error">{save.error.message}</p>}
 </>
}
