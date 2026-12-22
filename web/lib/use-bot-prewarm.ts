import { useEffect } from 'react';

type PageVisibility = {
  readonly visibilityState: string;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
};

/** One attempt per visible selection. A failed request is never automatically retried. */
export function prewarmWhenVisible(request: () => Promise<unknown>, page: PageVisibility = document) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sent = false;
  const schedule = () => {
    clearTimeout(timer);
    if (sent || page.visibilityState !== 'visible') return;
    timer = setTimeout(() => {
      sent = true;
      void request().catch(() => {
        // Startup is an optional latency optimization. Sending a task still uses
        // the authoritative lifecycle and reports any startup failure normally.
      });
    }, 500);
  };
  page.addEventListener('visibilitychange', schedule);
  schedule();
  return () => {
    clearTimeout(timer);
    page.removeEventListener('visibilitychange', schedule);
  };
}

export function useBotPrewarm(
  botId: string | undefined,
  enabled: boolean,
  api: (path: string, body: unknown) => Promise<unknown>,
) {
  useEffect(() => {
    if (!botId || !enabled) return;
    return prewarmWhenVisible(() => api(`/api/bots/${encodeURIComponent(botId)}/prewarm`, {}));
  }, [botId, enabled, api]);
}
