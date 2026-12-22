import { useState } from 'react'
import { Check, ChevronDown, Clock3, CircleAlert, CircleMinus, Pause, Square } from 'lucide-react'
import type { Bot, Task } from '../lib/api'
import { DebugTraces } from './debug-traces'
import { LoadingIndicator } from './loading'
import './recent-activity.css'

const PAGE_SIZE = 5
const isActive = (task: Task) => ['queued', 'running', 'dispatching'].includes(task.status)
const statusLabels: Record<string, string> = {
  queued: 'Queued', dispatching: 'Starting', running: 'Running',
  completed: 'Completed', failed: 'Failed', interrupted: 'Stopped', cancelled: 'Cancelled',
}

function TaskStatusIcon({ status }: { status: Task['status'] }) {
  if (status === 'running' || status === 'dispatching') return <LoadingIndicator size={12} />
  const StatusIcon = status === 'completed' ? Check : status === 'queued' ? Clock3
    : status === 'cancelled' ? CircleMinus : status === 'interrupted' ? Pause : CircleAlert
  return <StatusIcon size={12} aria-hidden="true" />
}

export function RecentActivity({ bot, onCancel, onSettings }: {
  bot: Bot
  onCancel: (taskId: Task['id']) => void
  onSettings: () => void
}) {
  const [limit, setLimit] = useState(PAGE_SIZE)
  const tasks = [...bot.tasks].reverse()
  const visible = tasks.filter((task, index) => index < limit || isActive(task))
  const remaining = tasks.length - visible.length

  return <section className="recent-activity" aria-label="Recent activity">
    <h3 className="inspector-section-heading">Recent activity <span className="recent-activity-count">{tasks.length}</span></h3>
    {!tasks.length ? <p className="empty-detail">Your bot’s work will appear here.</p> : <div className="recent-task-list">
      {visible.map(task => <article key={task.id} className="recent-task-row" data-status={task.status} data-active={isActive(task)}><details className="recent-task">
        <summary>
          <span className="recent-task-copy">
            <span className="recent-task-meta">
              <span className="recent-task-status"><TaskStatusIcon status={task.status}/>{statusLabels[task.status] ?? task.status}</span>
              <time dateTime={new Date(task.createdAt).toISOString()} title={new Date(task.createdAt).toLocaleString()}>{new Date(task.createdAt).toLocaleString([], {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'})}</time>
            </span>
            <span className="recent-task-prompt">{task.prompt || 'Untitled task'}</span>
          </span>
          <ChevronDown size={14} aria-hidden="true" />
        </summary>
        <div className="recent-task-detail">
          <dl>
            <div><dt>Created</dt><dd>{new Date(task.createdAt).toLocaleString()}</dd></div>
            {task.finishedAt != null && <div><dt>Finished</dt><dd>{new Date(task.finishedAt).toLocaleString()}</dd></div>}
            {task.modelConfiguration && <div><dt>Model</dt><dd>{task.modelConfiguration.model}</dd></div>}
          </dl>
          {task.recovery?.reason && <p>{task.recovery.reason}</p>}
        </div>
      </details>
        {isActive(task) && <div className="recent-task-actions"><button type="button" className="recent-task-cancel" onClick={() => onCancel(task.id)}><Square size={10} aria-hidden="true"/>Cancel task</button></div>}
      </article>)}
    </div>}
    <div className="recent-activity-actions">
      {remaining > 0 && <button type="button" className="recent-activity-action" onClick={() => setLimit(value => value + PAGE_SIZE)}>Show {Math.min(PAGE_SIZE, remaining)} older {remaining === 1 ? 'task' : 'tasks'}</button>}
      {limit > PAGE_SIZE && <button type="button" className="recent-activity-action" onClick={() => setLimit(PAGE_SIZE)}>Show less</button>}
    </div>
    <DebugTraces bot={bot} onSettings={onSettings} />
  </section>
}
