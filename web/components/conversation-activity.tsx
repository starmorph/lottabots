import {LoadingIndicator} from './loading'
import {ActivityCaption} from './activity-caption'
import {ActivityPresence} from './activity-presence'
import type {Bot} from '../lib/api'
import type {ConversationActivity as Activity} from '../lib/conversation-activity'
import {Avatar,Icon} from './ui'

export function ConversationActivity({bot,activity,sending,stopping,notice,announcement}:{bot:Bot;activity:Activity|null;sending:boolean;stopping:string;notice:string;announcement:string}){
 const label=sending?'Sending your message':stopping||activity?.label||notice
 const moving=!!(activity?.moving||sending)&&!stopping
 return <>
 <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
 <ActivityPresence key={bot.id} visible={!!label}><section className={`conversation-activity ${moving?'is-working':''}`} aria-label="Current activity">
  <span className="activity-avatar"><Avatar name={bot.name} botId={bot.id} config={bot.avatar} state={sending?'queued':stopping?'attention':activity?.state||'rest'} activityMotion={!!(activity?.moving||sending)&&!stopping} decorative/></span>
  <div className="activity-status-copy"><div className="activity-status-line"><ActivityCaption key={`${activity?.task?.id??''}:${label}`} label={label} moving={moving}/>{stopping&&<LoadingIndicator size={14}/>}</div>
  {!!activity?.details.length&&<details className="activity-tools"><summary>Recent tools<Icon name="chevron" size={12}/></summary><ul>{activity.details.map(item=><li key={item.id}><Icon name={item.finished?'check':'clock'} size={13}/><span>{item.label}</span><span className="tool-state">{item.finished?'Finished':'Started'}</span></li>)}</ul></details>}
  {notice&&activity&&<p className="activity-notice">{notice}</p>}
  </div>
 </section></ActivityPresence>
 </>
}
