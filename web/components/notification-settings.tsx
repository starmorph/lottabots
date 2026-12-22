import { useEffect, useState } from 'react';
import { Bell, BellOff } from 'lucide-react';
import { usePrivateSession } from './private-session';
import { LoadingLabel } from './loading';
import { useNotificationOperation } from '../lib/use-notifications';
import {
  disableBrowserNotifications,
  enableBrowserNotifications,
  notificationDefaults,
  readBrowserNotifications,
} from '../lib/notifications';
import type { BrowserNotificationState, NotificationPreferences } from '../lib/notifications';
import { ListGroup, ListRow } from './settings-list';
import './notification-settings.css';

const choices: { key: keyof NotificationPreferences; label: string; description: string }[] = [
  { key: 'replies', label: 'Bot replies', description: 'When a bot has a new reply for you.' },
  {
    key: 'tasks',
    label: 'Task updates',
    description: 'When work finishes or needs your attention.',
  },
  { key: 'reminders', label: 'Reminders', description: 'When a saved reminder is due.' },
];
export function NotificationSettings() {
  const { scope } = usePrivateSession();
  const [state, setState] = useState<BrowserNotificationState | null>(null);
  const [selected, setSelected] = useState<NotificationPreferences>(notificationDefaults);
  const [loadingError, setLoadingError] = useState('');
  const { busy, error, run } = useNotificationOperation();
  useEffect(() => {
    let mounted = true;
    void readBrowserNotifications(scope)
      .then((value) => {
        if (mounted) {
          setState(value);
          setSelected(value.preferences);
        }
      })
      .catch((error) => {
        if (mounted)
          setLoadingError(
            error instanceof Error ? error.message : 'Could not load notification settings.',
          );
      });
    return () => {
      mounted = false;
    };
  }, [scope]);
  const refresh = async () => {
    const next = await readBrowserNotifications(scope);
    setState(next);
    setSelected(next.preferences);
    window.dispatchEvent(new Event('render-bots-notifications-changed'));
  };
  const save = () => {
    if (!state?.configuration) return;
    const configuration = state.configuration;
    void run(async () => {
      await enableBrowserNotifications(scope, configuration, selected);
      await refresh();
    });
  };
  const unavailable =
    !state?.supported || !state.configuration?.webPushAvailable || state.permission === 'denied';
  return (
    <div className="notification-settings">
      <p className="settings-intro">
        Alerts for this browser use private, generic previews and open the right bot when selected.
      </p>
      {!state && !loadingError && (
        <p role="status" className="list-empty">
          <LoadingLabel>Loading notification settings…</LoadingLabel>
        </p>
      )}
      {loadingError && (
        <p role="alert" className="error">
          {loadingError}
        </p>
      )}
      {state && (
        <>
          <div className="list-group">
            <ListRow
              icon={state.enabled ? Bell : BellOff}
              title="This browser"
              status={{ label: state.enabled ? 'On' : 'Off', active: state.enabled }}
              meta={
                !state.supported
                  ? "This browser does not support push notifications here. On iPhone, add LottaBots to your Home Screen, then open it from there."
                  : state.permission === 'denied'
                    ? 'Notifications are blocked in your browser’s site settings. Allow them there to enable alerts.'
                    : !state.configuration?.webPushAvailable
                      ? 'The hub owner needs to configure web push before you can enable notifications.'
                      : 'You won’t be alerted while you’re viewing the same bot.'
              }
            >
              {state.enabled && (
                <button
                  type="button"
                  className="button small"
                  disabled={busy}
                  onClick={() => {
                    void run(async () => {
                      await disableBrowserNotifications(scope);
                      await refresh();
                    });
                  }}
                >
                  Turn off
                </button>
              )}
            </ListRow>
          </div>
          <ListGroup title="Notify me about">
            {choices.map((choice) => (
              <label className="list-row list-check" key={choice.key}>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={selected[choice.key]}
                  onChange={(event) =>
                    setSelected((value) => ({ ...value, [choice.key]: event.target.checked }))
                  }
                />
                <span className="list-row-main">
                  <span className="list-row-title">
                    <span>{choice.label}</span>
                  </span>
                  <span className="list-row-meta">{choice.description}</span>
                </span>
              </label>
            ))}
          </ListGroup>
          <p className="settings-intro">
            Each browser has its own notification settings. On iPhone, web notifications
            require the Home Screen app.
          </p>
          <div className="settings-save-bar">
            <button
              type="button"
              className="button small primary"
              disabled={busy || unavailable}
              onClick={save}
            >
              {busy ? (
                <LoadingLabel>Updating…</LoadingLabel>
              ) : state.enabled ? (
                'Save'
              ) : (
                'Enable notifications'
              )}
            </button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
}
