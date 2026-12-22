import { queuedTasks } from '../../shared/contracts/task-queue.ts'
import { toolActivityLabel as toolLabel } from '../../shared/contracts/tool-activity.ts'
import type {Bot,BotEvent,Task} from './api.ts'

export const activeTask=(bot:Bot)=>bot.tasks.find(t=>t.status==='running')||bot.tasks.find(t=>t.status==='dispatching')||queuedTasks(bot.tasks)[0]
export { toolActivityLabel as toolLabel } from '../../shared/contracts/tool-activity.ts'
export type ConversationActivity={label:string;state:'queued'|'working'|'handoff'|'attention';moving:boolean;task?:Task;details:{id:string;label:string;finished:boolean}[]}
function taskEvents(bot:Bot,task:Task){return bot.events.filter(e=>e.kind==='activity'&&e.taskId===task.id&&(e.phase==='tool'||e.phase==='thinking')&&(e.state==='started'||e.state==='finished'))}
function toolDetails(events:BotEvent[]){
 const details:{id:string;label:string;finished:boolean}[]=[]
 for(const e of events){
  if(e.phase!=='tool')continue
  if(e.state==='started')details.push({id:e.id,label:toolLabel(e.tool),finished:false})
  else if(details.at(-1))details[details.length-1].finished=true
 }
 return details.slice(-6)
}
/** Status comes from task-bound lifecycle metadata, never model prose or tool arguments. */
export function conversationActivity(bot:Bot,bots:Bot[]):ConversationActivity|null{
 const task=activeTask(bot)
 if(task){
  const events=taskEvents(bot,task),details=toolDetails(events)
  if(task.status==='queued' && bot.workspace?.blockedByCommand)return {label:'Waiting for the previous sandbox command',state:'attention',moving:false,task,details}
  if(bot.paused)return {label:'Paused · send a message to continue',state:'attention',moving:false,task,details}
  if(task.status!=='running')return {label:'Waiting to start',state:'queued',moving:true,task,details}
  const latest=events.at(-1)
  const label=task.partialReply?.state==='streaming'&&task.partialReply.text?'Replying':latest?.state==='started'?(latest.phase==='thinking'?'Thinking':toolLabel(latest.tool)):'Working'
  return {label,state:latest?.tool==='handoff'&&latest.state==='started'?'handoff':'working',moving:true,task,details}
 }
 const latest=bot.tasks.at(-1)
 if(latest?.status==='completed'&&!bot.paused){
  const recipients=bots.filter(b=>b.tasks.some(t=>t.parentId===latest.id&&['queued','dispatching','running'].includes(t.status)))
  if(recipients.length)return {label:recipients.length===1?`Waiting for ${recipients[0].name}`:'Waiting for teammates',state:'handoff',moving:recipients.some(b=>!b.paused),details:[]}
 }
 if(bot.desktop?.status==='starting')return {label:'Starting a computer',state:'working',moving:true,details:[]}
 return null
}

export function taskOutcome(task?:Task){
 if(!task)return ''
 if(task.status==='completed')return 'Reply complete'
 if(task.status==='failed')return 'Task failed'
 if(task.status==='cancelled')return 'Task cancelled'
 if(task.status==='interrupted')return 'Task stopped'
 return ''
}
