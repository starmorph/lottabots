import { useQuery } from '@tanstack/react-query';
import { Bell, CircleAlert, Clock3 } from 'lucide-react';
import type { Bot } from '../lib/api';
import { scheduleQuery } from '../lib/schedule-query';
import { usePrivateSession } from './private-session';
import { LoadingLabel } from './loading';
import { RefreshButton } from './refresh-button';
import { RoutineItems } from './routines';
import type { RoutineSnapshot } from './routines';
import { ReminderItems } from './reminders';
import type { ReminderSnapshot } from './reminders';
import './bot-schedule.css';

export function BotSchedule({ bot }: { bot: Pick<Bot, 'id' | 'name'> }) {
  const { scope } = usePrivateSession();
  const routines = useQuery(scheduleQuery<RoutineSnapshot>(scope, 'routines', bot.id));
  const reminders = useQuery(scheduleQuery<ReminderSnapshot>(scope, 'reminders', bot.id));
  const pending = reminders.data?.reminders.filter((item) => item.status === 'pending');
  const ready = !!routines.data && !!reminders.data;
  const failed = routines.isError || reminders.isError;
  const empty = ready && !routines.data?.routines.length && !pending?.length;
  const upcoming =
    (routines.data?.automaticRunsEnabled
      ? routines.data.routines.filter((item) => item.enabled && item.nextRunAt).length
      : 0) + (pending?.length ?? 0);
  const failures = [
    routines.isError
      ? routines.data
        ? 'Routines couldn’t refresh; showing saved routines.'
        : 'Routines couldn’t load.'
      : '',
    reminders.isError
      ? reminders.data
        ? 'Reminders couldn’t refresh; showing saved reminders.'
        : 'Reminders couldn’t load.'
      : '',
  ]
    .filter(Boolean)
    .join(' ');
  const refresh = () => Promise.all([routines.refetch(), reminders.refetch()]);
  return (
    <section className="bot-schedule" aria-label={`${bot.name} schedule`}>
      <header className="schedule-heading">
        <h3>Schedule</h3>
        <span>{ready ? `${upcoming} upcoming${failed ? ' · saved' : ''}` : 'Upcoming'}</span>
        <RefreshButton
          label="Refresh schedule"
          className="routines-icon"
          onRefresh={refresh}
          disabled={routines.isPending && reminders.isPending}
        />
      </header>
      {failed && (
        <div className="schedule-notice" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          <p>
            {failures}{' '}
            <button
              type="button"
              disabled={routines.isFetching || reminders.isFetching}
              onClick={() => void refresh()}
            >
              Try again
            </button>
          </p>
        </div>
      )}
      {(routines.isPending || reminders.isPending) && (
        <p className="schedule-loading" role="status">
          <LoadingLabel>Loading schedule…</LoadingLabel>
        </p>
      )}
      {empty && !failed && (
        <div className="schedule-empty">
          <Clock3 size={20} aria-hidden="true" />
          <h4>Nothing scheduled</h4>
          <p>Ask {bot.name} in chat to schedule a task or set a reminder.</p>
        </div>
      )}
      {routines.data && (
        <div className="schedule-routines">
          {!!routines.data.routines.length && (
            <h4 className="schedule-group-heading">
              <Clock3 size={13} aria-hidden="true" />
              Routines
            </h4>
          )}
          <RoutineItems snapshot={routines.data} stale={routines.isError} />
        </div>
      )}
      {reminders.data && (
        <div className="schedule-reminders">
          {!!pending?.length && (
            <h4 className="schedule-group-heading">
              <Bell size={13} aria-hidden="true" />
              Reminders
            </h4>
          )}
          <ReminderItems snapshot={reminders.data} stale={reminders.isError} />
        </div>
      )}
      <footer className="schedule-counts">
        <span>
          <Clock3 size={13} aria-hidden="true" />
          {routines.data ? routines.data.routines.length : '—'}{' '}
          {routines.data?.routines.length === 1 ? 'routine' : 'routines'}
        </span>
        <span>
          <Bell size={13} aria-hidden="true" />
          {pending ? pending.length : '—'} {pending?.length === 1 ? 'reminder' : 'reminders'}
        </span>
      </footer>
    </section>
  );
}
