import {scheduleQuery} from '../lib/schedule-query'
import {RefreshButton} from './refresh-button'
import {LoadingLabel} from './loading'
import {useRef,useState} from 'react'
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query'
import {ChevronDown,Clock3,Pause,Play,Trash2} from 'lucide-react'
import {usePrivateSession} from './private-session'
import type {Bot} from '../lib/api'
import './routines.css'

type Occurrence={id:string;scheduledAt:string;status:string;taskId?:string;reason?:string}
type Routine={trigger?:'webhook';id:string;botId:string;name:string;prompt:string;expression:string;timeZone:string;enabled:boolean;scheduleVersion:number;nextRunAt:string|null;createdAt:number;updatedAt:number;occurrences:Occurrence[]}
export type RoutineSnapshot={routines:Routine[];automaticRunsEnabled:boolean;budget?:{currency:string;dailyLimitMicros:number;timeZone:string}}
type Action='pause'|'resume'|'run'|'delete'
type RequestTickets=Record<string,string>
const statusLabels:Record<string,string>={queued:'Queued',running:'Running',completed:'Completed',failed:'Failed',cancelled:'Cancelled',interrupted:'Interrupted',skipped:'Skipped',pending:'Pending',dispatched:'Started',dispatching:'Starting',dispatch_unknown:'Start unconfirmed',skipped_overlap:'Skipped: previous run active',skipped_misfire:'Skipped: missed time',paused:'Paused'}
const reasonLabels:Record<string,string>={
 paused:'The routine was paused.',bot_paused:'The bot was paused.',
 overlapping:'The previous run of this routine was still active.',skipped_overlap:'The previous run of this routine was still active or unconfirmed.',
 skipped_misfire:'The scheduled time was missed.',automatic_runs_disabled:'Automatic runs are not enabled for this Bot Hub.',
 authorization_changed:'Bot Hub access changed. Review access before running again.',configuration_changed:'The bot configuration changed. Review it before running again.',
 reconnect_required:'A connection needs to be reconnected.',queue_full:'The bot’s task queue was full.',
 budget_not_ready:'Automatic run budget setup is not complete.',cost_bound_unavailable:'A safe cost limit could not be established.',cost_quote_expired:'The cost estimate expired before the run could start.',budget_day_boundary:'The run crossed the daily budget boundary.',
 daily_budget_exhausted:'The hub’s daily budget was reached.',daily_budget_exceeded:'The hub’s daily budget was reached.',budget_exceeded:'The hub’s daily budget was reached.',
}
const statusLabel=(status:string)=>statusLabels[status]||status.replaceAll('_',' ')
function timeLabel(value:string,timeZone:string){try{return new Intl.DateTimeFormat(undefined,{timeZone,month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(value))}catch{return 'Time unavailable'}}
/** Only describe exact common patterns; leave other valid expressions visible as custom schedules. */
function scheduleLabel(expression:string){
 const [minute,hour,day,month,weekday,...extra]=expression.trim().split(/\s+/)
 if(extra.length||!weekday)return 'Custom schedule'
 if(day==='*'&&month==='*'){
  if(/^\d+$/.test(minute)&&/^\d+$/.test(hour)&&Number(minute)<60&&Number(hour)<24){
   const time=`${String(Number(hour)).padStart(2,'0')}:${String(Number(minute)).padStart(2,'0')}`
   if(weekday==='*')return `Daily at ${time}`
   if(weekday==='1-5'||weekday==='1,2,3,4,5')return `Weekdays at ${time}`
   if(/^[0-7]$/.test(weekday))return `Every ${['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][Number(weekday)%7]} at ${time}`
  }
  if(weekday==='*'&&hour==='*'&&minute==='0')return 'Every hour'
 }
 return 'Custom schedule'
}

export function Routines({bot,heading='Routines'}:{bot:Pick<Bot,'id'|'name'>;heading?:string}){
 const {scope}=usePrivateSession()
 const query=useQuery(scheduleQuery<RoutineSnapshot>(scope,'routines',bot.id))
 return <section className="routines-section" aria-label={`${bot.name} routines`}>
  <header className="routines-heading"><h3><Clock3 size={14} aria-hidden="true"/>{heading}{query.data&&<span className="routines-count">{query.data.routines.length}</span>}</h3><RefreshButton className="routines-icon" label="Refresh routines" disabled={query.isPending} onRefresh={()=>query.refetch()}/></header>
  {query.isPending&&<p className="routines-copy" role="status"><LoadingLabel>Loading routines…</LoadingLabel></p>}
  {query.isError&&<p className="routines-error" role="alert">{query.data?'Couldn’t refresh routines. Showing the last saved state.':'Couldn’t load routines.'} <button type="button" disabled={query.isFetching} onClick={()=>void query.refetch()}>Try again</button></p>}
  {query.data&&<RoutineItems snapshot={query.data} stale={query.isError}/>}
  {query.data&&!query.data.routines.length&&<p className="routines-copy">Ask {bot.name} in chat to schedule a task. Saved routines will appear here.</p>}
 </section>
}

/** Shared by the standalone list and the combined inspector schedule. */
export function RoutineItems({snapshot,stale}:{snapshot:RoutineSnapshot;stale:boolean}){
 return <>
  {snapshot.budget&&<p className="routines-setup">Configured hub cap: {new Intl.NumberFormat(undefined,{style:'currency',currency:snapshot.budget.currency}).format(snapshot.budget.dailyLimitMicros/1_000_000)} / day for automatic runs · {snapshot.budget.timeZone}</p>}
  {!snapshot.automaticRunsEnabled&&<p className="routines-setup">Automatic runs are disabled for this Bot Hub. You can still run a routine manually.</p>}
  <div className="routine-list">{snapshot.routines.map(routine=><RoutineCard key={routine.id} routine={routine} stale={stale} automaticRunsEnabled={snapshot.automaticRunsEnabled}/>)}</div>
 </>
}

function RoutineCard({routine,stale,automaticRunsEnabled}:{routine:Routine;stale:boolean;automaticRunsEnabled:boolean}){
 const {scope}=usePrivateSession(),client=useQueryClient(),inFlight=useRef(false)
 const [confirmDelete,setConfirmDelete]=useState(false),[notice,setNotice]=useState('')
 const queryKey=['routines',routine.botId],ticketsKey=['routine-requests',routine.botId]
 const history=[...routine.occurrences].sort((a,b)=>Date.parse(b.scheduledAt)-Date.parse(a.scheduledAt)),latest=history[0]
 const mutation=useMutation({retry:false,mutationFn:async(action:Action)=>{
  // Keep an uncertain request's ID across sidebar/bot switches, within this private session only.
  const ticket=`${routine.id}:${routine.scheduleVersion}:${action}`,tickets=client.getQueryData<RequestTickets>(ticketsKey)||{},requestId=tickets[ticket]||crypto.randomUUID()
  client.setQueryDefaults(ticketsKey,{gcTime:Infinity});client.setQueryData(ticketsKey,{...tickets,[ticket]:requestId})
  await scope.json(`/api/bots/${encodeURIComponent(routine.botId)}/routines/${encodeURIComponent(routine.id)}/${action}`,{requestId})
  scope.assertActive()
  client.setQueryData<RequestTickets>(ticketsKey,current=>{const next={...current};delete next[ticket];return next})
 },onSuccess:async(_,action)=>{
  setConfirmDelete(false);setNotice(action==='run'?'Run requested.':action==='pause'?'Routine paused.':action==='resume'?'Routine enabled.':'Routine deleted.')
  // Update only after the server confirms the change, then refresh authoritative history.
  await client.cancelQueries({queryKey});scope.assertActive()
  if(action!=='run')client.setQueryData<RoutineSnapshot>(queryKey,current=>current?{...current,routines:action==='delete'?current.routines.filter(item=>item.id!==routine.id):current.routines.map(item=>item.id===routine.id?{...item,enabled:action==='resume'}:item)}:current)
  await Promise.all([client.invalidateQueries({queryKey}),client.invalidateQueries({queryKey:['workspace']})])
 }})
 async function act(action:Action){if(inFlight.current||stale)return;inFlight.current=true;setNotice('');try{await mutation.mutateAsync(action)}catch{/* Show the scoped error; never automatically repeat an uncertain mutation. */}finally{inFlight.current=false}}
 const pending=mutation.isPending,disabled=pending||stale
 return <article className="routine-card" aria-label={routine.name}>
  <div className="routine-title"><h4>{routine.name}</h4><span className={`routine-enabled ${routine.enabled?'is-enabled':''}`}>{routine.enabled?'Enabled':'Paused'}</span></div>
  <p className="routine-schedule">{routine.trigger==='webhook'?'On webhook delivery':scheduleLabel(routine.expression)}</p><p className="routine-zone">{routine.timeZone}</p>
  <p className="routine-next">{!routine.enabled?'Schedule paused':!automaticRunsEnabled?'Automatic runs not active':routine.trigger==='webhook'?'Waiting for events':routine.nextRunAt?<><span>Next </span><time dateTime={routine.nextRunAt}>{timeLabel(routine.nextRunAt,routine.timeZone)}</time></>:'Next run not scheduled'}</p>
  {latest&&<p className="routine-latest"><span data-status={latest.status}>{statusLabel(latest.status)}</span><time dateTime={latest.scheduledAt}>{timeLabel(latest.scheduledAt,routine.timeZone)}</time></p>}
  <details className="routine-details"><summary>Instructions & history<ChevronDown size={13} aria-hidden="true"/></summary><p className="routine-prompt">{routine.prompt}</p><p className="routine-expression">Schedule <code>{routine.expression}</code></p>
   {!history.length?<p className="routines-copy">No runs yet.</p>:<ol className="routine-history">{history.map(item=><li key={item.id}><div><span data-status={item.status}>{statusLabel(item.status)}</span><time dateTime={item.scheduledAt}>{timeLabel(item.scheduledAt,routine.timeZone)}</time></div>{item.reason&&<p>{reasonLabels[item.reason]||item.reason.replaceAll('_',' ')}</p>}</li>)}</ol>}
  </details>
  <div className="routine-actions"><button type="button" disabled={disabled} onClick={()=>void act('run')}>{pending&&mutation.variables==='run'?<LoadingLabel>Starting…</LoadingLabel>:<><Play size={12} aria-hidden="true"/>Run now</>}</button><button type="button" disabled={disabled} onClick={()=>void act(routine.enabled?'pause':'resume')}>{pending&&mutation.variables!=='run'&&mutation.variables!=='delete'?<LoadingLabel>Saving…</LoadingLabel>:<>{routine.enabled?<Pause size={12} aria-hidden="true"/>:<Play size={12} aria-hidden="true"/>}{routine.enabled?'Pause':'Resume'}</>}</button><button type="button" className="routine-delete" aria-label={`Delete ${routine.name}`} title="Delete routine" disabled={disabled} onClick={()=>setConfirmDelete(true)}><Trash2 size={13} aria-hidden="true"/></button></div>
  {confirmDelete&&<div className="routine-delete-confirm"><p>Delete this routine?</p><div><button type="button" disabled={pending} onClick={()=>setConfirmDelete(false)}>Keep routine</button><button type="button" disabled={disabled} onClick={()=>void act('delete')}>{pending?<LoadingLabel>Deleting…</LoadingLabel>:'Delete routine'}</button></div></div>}
  {mutation.error&&<p className="routines-error" role="alert">This change could not be confirmed. Refresh routines before trying again.</p>}
  {notice&&<p className="routine-notice" role="status">{notice}</p>}
 </article>
}
