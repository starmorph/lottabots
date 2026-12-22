import { useEffect, useState } from 'react';
import type { SessionScope } from './session-scope';
import {
  notificationPresence,
  notificationRoute,
  restoreBrowserNotifications,
} from './notifications';

export function useNotificationPresence(scope: SessionScope, botId: string | null) {
  useEffect(() => {
    void restoreBrowserNotifications(scope).catch(() => undefined);
  }, [scope]);
  useEffect(() => {
    const update = () => {
      void notificationPresence(
        scope,
        botId,
        botId !== null && document.visibilityState === 'visible' && document.hasFocus(),
      ).catch(() => undefined);
    };
    update();
    const timer = window.setInterval(update, 15000);
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    document.addEventListener('visibilitychange', update);
    window.addEventListener('render-bots-notifications-changed', update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('render-bots-notifications-changed', update);
    };
  }, [scope, botId]);
}

export function useNotificationOperation() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const run = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not update notifications.');
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

export function useNotificationRouting(
  scope: SessionScope,
  openBot: (id: string) => Promise<void>,
) {
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const receive = (event: MessageEvent<unknown>) => {
      if (
        !(event.source instanceof ServiceWorker) ||
        new URL(event.source.scriptURL).origin !== location.origin ||
        !event.source.scriptURL.endsWith('/notifications-sw.js')
      )
        return;
      void notificationRoute(scope, event.data)
        .then(async (botId) => {
          if (!botId) return;
          // Claim routing before the private refresh so a slow network cannot trigger
          // a full page navigation that would discard this tab's drafts.
          event.ports[0]?.postMessage({ handled: true });
          await openBot(botId);
        })
        .catch(() => undefined);
    };
    navigator.serviceWorker.addEventListener('message', receive);
    return () => navigator.serviceWorker.removeEventListener('message', receive);
  }, [scope, openBot]);
}
