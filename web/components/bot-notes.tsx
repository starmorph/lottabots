import {repairInterval} from '../lib/live-queries';
import {RefreshButton} from './refresh-button'
import {LoadingLabel} from './loading'
import {useId,useRef,useState} from 'react'
import {useIsMutating,useMutation,useQuery,useQueryClient} from '@tanstack/react-query'
import {ChevronDown,Pencil,Plus,StickyNote,Trash2} from 'lucide-react'
import {ApiError} from '../lib/api'
import type {Bot} from '../lib/api'
import {usePrivateSession} from './private-session'
import './bot-notes.css'

type SavedNote={id:string;botId:string;title:string;content:string;version:number;createdAt:number;updatedAt:number;sourceTaskId?:string}
type Snapshot={notes:SavedNote[]}
type Draft={draftId:string;revision:number;id?:string;version?:number;title:string;content:string}
type Change={action:'create'|'update'|'delete';id?:string;version?:number;title?:string;content?:string;draftId?:string;revision?:number}
const MAX_NOTES=32,MAX_TOTAL=24000
function updatedAt(time:number){try{return new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(time))}catch{return 'Time unavailable'}}

export function BotNotes({bot}:{bot:Pick<Bot,'id'|'name'>}){
 const {scope}=usePrivateSession(),client=useQueryClient(),bodyId=useId(),fieldId=useId(),inFlight=useRef(false)
 const [expanded,setExpanded]=useState(true),[deleting,setDeleting]=useState<Pick<SavedNote,'id'|'title'|'version'>|null>(null),[notice,setNotice]=useState('')
 const queryKey=['notes',bot.id],draftKey=['note-draft',bot.id],ticketsKey=['note-requests',bot.id],mutationKey=['note-write',bot.id]
 const query=useQuery({queryKey,queryFn:({signal})=>scope.json<Snapshot>(`/api/bots/${encodeURIComponent(bot.id)}/notes`,undefined,signal),retry:false,refetchInterval:q=>q.state.error?false:repairInterval(scope,10000)})
 // Drafts stay in this private session's cache; account changes dispose the entire cache.
 const draftQuery=useQuery<Draft|null>({queryKey:draftKey,queryFn:async()=>null,enabled:false,initialData:null,gcTime:Infinity})
 const draft=draftQuery.data,notes=query.data?.notes||[],busy=useIsMutating({mutationKey})>0
 const current=draft?.id?notes.find(note=>note.id===draft.id):undefined
 const gone=!!draft?.id&&!!query.data&&!current,changed=!!draft?.id&&!!current&&draft.version!==current.version
 const title=draft?.title.trim()||'',content=draft?.content.trim()||''
 const total=notes.reduce((sum,note)=>sum+(note.id===draft?.id?0:note.content.length),0)+content.length
 const full=notes.length>=MAX_NOTES,overBudget=total>MAX_TOTAL
 const unchanged=!!current&&title===current.title&&content===current.content
 const canSave=!!draft&&!!title&&!!content&&title.length<=80&&content.length<=3000&&!overBudget&&!gone&&!changed&&!unchanged&&(!full||!!draft.id)&&!!query.data&&!query.isError&&!busy
 const setDraft=(next:Draft|null)=>client.setQueryData<Draft|null>(draftKey,next)
 function start(note?:SavedNote){if(draft||busy)return;setDeleting(null);setNotice('');mutation.reset();setExpanded(true);setDraft({draftId:crypto.randomUUID(),revision:0,...(note?{id:note.id,version:note.version}:{}),title:note?.title||'',content:note?.content||''})}
 function edit(field:'title'|'content',value:string){client.setQueryData<Draft|null>(draftKey,latest=>latest?{...latest,[field]:value,revision:latest.revision+1}:latest)}
 const mutation=useMutation({mutationKey,retry:false,mutationFn:async(change:Change)=>{
  const {action,id,version,title,content}=change,payload=action==='delete'?{version}:{...(action==='update'?{version}:{}),title,content}
  const fingerprint=JSON.stringify([action,id,payload]),tickets=client.getQueryData<Record<string,string>>(ticketsKey)||{},requestId=tickets[fingerprint]||crypto.randomUUID()
  client.setQueryDefaults(ticketsKey,{gcTime:Infinity});client.setQueryData(ticketsKey,{...tickets,[fingerprint]:requestId})
  const path=`/api/bots/${encodeURIComponent(bot.id)}/notes${action==='create'?'':`/${encodeURIComponent(id!)}/${action}`}`
  await scope.json(path,{...payload,requestId});scope.assertActive()
  client.setQueryData<Record<string,string>>(ticketsKey,existing=>{const next={...existing};delete next[fingerprint];return next})
 },onSuccess:async(_,change)=>{
  scope.assertActive();setDeleting(null);setNotice(change.action==='delete'?'Note deleted.':'Note saved.')
  client.setQueryData<Draft|null>(draftKey,latest=>latest?.draftId===change.draftId&&latest?.revision===change.revision?null:latest)
  await client.cancelQueries({queryKey});scope.assertActive()
  if(change.action==='delete')client.setQueryData<Snapshot>(queryKey,data=>data?{notes:data.notes.filter(note=>note.id!==change.id)}:data)
  await client.invalidateQueries({queryKey})
 },onError:async error=>{if(error instanceof ApiError&&error.status===409)await client.invalidateQueries({queryKey})}})
 async function write(change:Change){if(inFlight.current||busy||query.isError)return;inFlight.current=true;setNotice('');try{await mutation.mutateAsync(change)}catch{/* Preserve the draft and request ID; do not retry an uncertain write. */}finally{inFlight.current=false}}
 function resolveConflict(useLatest:boolean){if(!draft||!current)return;setDraft({...draft,version:current.version,revision:draft.revision+1,...(useLatest?{title:current.title,content:current.content}:{})});mutation.reset()}
 const conflict=mutation.error instanceof ApiError&&mutation.error.status===409
 const editor=draft&&<form className="note-editor" aria-label={draft.id?'Edit saved note':'New saved note'} onSubmit={event=>{event.preventDefault();if(canSave)void write({action:draft.id?'update':'create',id:draft.id,version:draft.version,title,content,draftId:draft.draftId,revision:draft.revision})}}>
  <h4>{draft.id?'Edit note':'New note'}</h4>
  {changed&&<div className="note-conflict" role="alert"><p>This note changed since you opened it. Your draft is kept below.</p><details><summary>Latest saved version</summary><strong>{current?.title}</strong><p className="note-content">{current?.content}</p></details><div className="note-actions"><button type="button" disabled={busy} onClick={()=>resolveConflict(true)}>Use latest text</button><button type="button" disabled={busy} onClick={()=>resolveConflict(false)}>Keep my draft</button></div></div>}
  {gone&&<div className="note-conflict" role="alert"><p>This note was deleted. Your draft is still here.</p><button type="button" disabled={busy||full} onClick={()=>{setDraft({...draft,id:undefined,version:undefined,revision:draft.revision+1});mutation.reset()}}>Save as a new note</button></div>}
  <label htmlFor={`${fieldId}-title`}>Title<input id={`${fieldId}-title`} value={draft.title} onChange={e=>edit('title',e.target.value)} maxLength={80} required disabled={busy} autoFocus/></label>
  <label htmlFor={`${fieldId}-content`}>Note<textarea id={`${fieldId}-content`} value={draft.content} onChange={e=>edit('content',e.target.value)} maxLength={3000} required rows={5} disabled={busy}/></label>
  <p className="note-counter">{draft.content.length.toLocaleString()} / 3,000 characters</p>
  {overBudget&&<p className="notes-error" role="alert">These notes exceed the 24,000-character limit by {(total-MAX_TOTAL).toLocaleString()}. Shorten this note or remove another.</p>}
  {!draft.id&&full&&<p className="notes-error" role="alert">This bot already has 32 notes. Remove one before adding another.</p>}
  <div className="note-actions"><button type="submit" className="note-save" disabled={!canSave}>{busy?<LoadingLabel>Saving…</LoadingLabel>:'Save note'}</button><button type="button" disabled={busy} onClick={()=>{setDraft(null);mutation.reset();setNotice('')}}>Cancel</button></div>
 </form>
 return <section className="bot-notes" aria-label={`${bot.name} saved notes`}>
  <header className="notes-heading"><h3><button type="button" className="notes-disclosure" aria-expanded={expanded} aria-controls={bodyId} onClick={()=>setExpanded(!expanded)}><StickyNote size={14} aria-hidden="true"/>Saved notes{query.data&&<span>{notes.length}</span>}<ChevronDown size={13} aria-hidden="true"/></button></h3><div><RefreshButton className="notes-icon" label="Refresh saved notes" disabled={query.isPending} onRefresh={()=>query.refetch()}/><button type="button" className="notes-icon" aria-label="Add saved note" title="Add saved note" disabled={!!draft||busy||full||!query.data||query.isError} onClick={()=>start()}><Plus size={16} aria-hidden="true"/></button></div></header>
  <div id={bodyId} hidden={!expanded}>
   <p className="notes-help">Notes explicitly saved for {bot.name}.</p>
   {query.isPending&&<p className="notes-help" role="status"><LoadingLabel>Loading notes…</LoadingLabel></p>}
   {query.isError&&<p className="notes-error" role="alert">Couldn’t refresh saved notes. <button type="button" disabled={query.isFetching} onClick={()=>void query.refetch()}>Try again</button></p>}
   {mutation.error&&<p className="notes-error" role="alert">{conflict?'The saved note changed. Review the latest version before trying again.':'The change could not be confirmed. Your draft is kept. Refresh notes before trying again.'}</p>}
   {notice&&<p className="notes-notice" role="status">{notice}</p>}
   {(!draft?.id||gone)&&editor}
   {query.data&&!notes.length&&!draft&&<p className="notes-empty">No saved notes yet. Add one here, or ask {bot.name} in chat to save something.</p>}
   {full&&!draft&&<p className="notes-help">32-note limit reached. Edit or remove a note to make room.</p>}
   <div className="saved-notes-list">{[...notes].sort((a,b)=>b.updatedAt-a.updatedAt).map(note=><article className="saved-note" key={note.id} aria-label={note.title}>{draft?.id===note.id?editor:<details><summary><span>{note.title}</span><ChevronDown size={13} aria-hidden="true"/></summary><p className="note-content">{note.content}</p><p className="note-meta">Updated <time dateTime={new Date(note.updatedAt).toISOString()}>{updatedAt(note.updatedAt)}</time>{note.sourceTaskId&&' · Saved during a task'}</p><div className="note-actions"><button type="button" disabled={!!draft||busy||query.isError} onClick={()=>start(note)}><Pencil size={12} aria-hidden="true"/>Edit</button><button type="button" disabled={busy||query.isError||!!draft} onClick={()=>{setDeleting({id:note.id,title:note.title,version:note.version});mutation.reset();setNotice('')}}><Trash2 size={12} aria-hidden="true"/>Delete</button></div>
    {deleting?.id===note.id&&<div className="note-delete-confirm"><p>{deleting.version!==note.version?'This note changed. Review it again before deleting.':'Delete this saved note?'}</p><div className="note-actions"><button type="button" disabled={busy} onClick={()=>setDeleting(null)}>Keep note</button><button type="button" disabled={busy||query.isError||deleting.version!==note.version} onClick={()=>void write({action:'delete',id:note.id,version:deleting.version})}>{busy?<LoadingLabel>Deleting…</LoadingLabel>:'Delete note'}</button></div></div>}
   </details>}</article>)}</div>
  </div>
 </section>
}
