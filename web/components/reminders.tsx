import {scheduleQuery} from '../lib/schedule-query'
import {RefreshButton} from './refresh-button'
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query'
import {Bell,X} from 'lucide-react'
import {useRef} from 'react'
import {usePrivateSession} from './private-session'
import {LoadingLabel} from './loading'
import type {Bot} from '../lib/api'
import './routines.css'

type Reminder={id:string;botId:string;message:string;dueAt:string;timeZone:string;status:'pending'|'delivered'|'cancelled';version:number}
export type ReminderSnapshot={reminders:Reminder[]}
function timeLabel(reminder:Reminder){return new Intl.DateTimeFormat(undefined,{timeZone:reminder.timeZone,month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(reminder.dueAt))}

export function Reminders({bot}:{bot:Pick<Bot,'id'|'name'>}){
 const {scope}=usePrivateSession()
 const query=useQuery(scheduleQuery<ReminderSnapshot>(scope,'reminders',bot.id))
 const pending=query.data?.reminders.filter(item=>item.status==='pending')||[]
 return <section className="routines-section" aria-label={`${bot.name} reminders`}>
  <header className="routines-heading"><h3><Bell size={14} aria-hidden="true"/>Reminders{query.data&&<span className="routines-count">{pending.length}</span>}</h3><RefreshButton className="routines-icon" label="Refresh reminders" disabled={query.isPending} onRefresh={()=>query.refetch()}/></header>
  {query.isPending&&<p className="routines-copy" role="status"><LoadingLabel>Loading reminders…</LoadingLabel></p>}
  {query.isError&&<p className="routines-error" role="alert">{query.data?'Couldn’t refresh reminders. Showing the last saved state.':'Couldn’t load reminders.'} <button type="button" disabled={query.isFetching} onClick={()=>void query.refetch()}>Try again</button></p>}
  {query.data&&<>
   {!pending.length&&<p className="routines-copy">Ask {bot.name} in chat to remind you. One-time reminders will appear here.</p>}
   <ReminderItems snapshot={query.data} stale={query.isError}/>
  </>}
 </section>
}

export function ReminderItems({snapshot,stale}:{snapshot:ReminderSnapshot;stale:boolean}){
 const pending=snapshot.reminders.filter(item=>item.status==='pending'),history=snapshot.reminders.filter(item=>item.status!=='pending')
 return <>
  {!!pending.length&&<div className="routine-list">{pending.map(reminder=><ReminderCard key={`${reminder.id}:${reminder.version}`} reminder={reminder} stale={stale}/>)}</div>}
  {!!history.length&&<details className="routine-details"><summary>Recent reminders <span className="routines-count">{history.length}</span></summary><ol className="routine-history">{history.map(reminder=><li key={reminder.id}><p className="reminder-message">{reminder.message}</p><div><span>{reminder.status==='delivered'?'Delivered':'Cancelled'}</span><time dateTime={reminder.dueAt}>{timeLabel(reminder)} · {reminder.timeZone}</time></div></li>)}</ol></details>}
 </>
}

function ReminderCard({reminder,stale}:{reminder:Reminder;stale:boolean}){
 const {scope}=usePrivateSession(),client=useQueryClient(),inFlight=useRef(false)
 const queryKey=['reminders',reminder.botId]
 const mutation=useMutation({retry:false,mutationFn:async()=>{
  const result=await scope.json<{reminder:Reminder}>(`/api/bots/${encodeURIComponent(reminder.botId)}/reminders/${reminder.id}/cancel`,{version:reminder.version,requestId:`cancel:${reminder.id}:${reminder.version}`})
  scope.assertActive();return result.reminder
 },onSuccess:async(updated)=>{
  await client.cancelQueries({queryKey});scope.assertActive()
  client.setQueryData<ReminderSnapshot>(queryKey,current=>current?{reminders:current.reminders.map(item=>item.id===updated.id?updated:item)}:current)
  await client.invalidateQueries({queryKey})
 }})
 async function cancel(){if(inFlight.current||stale)return;inFlight.current=true;try{await mutation.mutateAsync()}catch{/* Show uncertainty. Never automatically repeat the mutation. */}finally{inFlight.current=false}}
 return <article className="routine-card" aria-label={reminder.message}>
  <p className="reminder-message">{reminder.message}</p>
  <p className="routine-next"><time dateTime={reminder.dueAt}>{timeLabel(reminder)}</time> · once</p><p className="routine-zone">{reminder.timeZone}</p>
  <div className="routine-actions"><button type="button" disabled={mutation.isPending||stale} onClick={()=>void cancel()}>{mutation.isPending?<LoadingLabel>Cancelling…</LoadingLabel>:<><X size={12} aria-hidden="true"/>Cancel reminder</>}</button></div>
  {mutation.isError&&<p className="routines-error" role="alert">Cancellation could not be confirmed. Refresh reminders to check its status.</p>}
 </article>
}
