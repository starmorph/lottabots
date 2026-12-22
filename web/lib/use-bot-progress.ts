import { useQueryClient } from '@tanstack/react-query';
import { liveQueries } from './live-queries.ts';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { VisibleBotProgress } from './bot-progress.ts';
import type { SessionScope } from './session-scope.ts';
import { readBotProgressStream, retainBotProgress } from './bot-progress-stream.ts';

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const aborted = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', aborted);
      resolve();
    }, ms);
    signal.addEventListener('abort', aborted, { once: true });
  });
}

function observeVisibility(notify: () => void) {
  document.addEventListener('visibilitychange', notify);
  return () => document.removeEventListener('visibilitychange', notify);
}
const isVisible = () => document.visibilityState === 'visible';

export function useBotProgress(
  botId: string | undefined,
  scope: SessionScope,
  onRefresh: () => void,
  onUnauthorized: () => void,
): { progress: VisibleBotProgress | null; connected: boolean } {
  const client = useQueryClient();
  const visible = useSyncExternalStore(observeVisibility, isVisible);
  const [progress, setProgress] = useState<VisibleBotProgress | null>(null);
  const [connectedBot, setConnectedBot] = useState<string | null>(null);
  const callbacks = useRef({ onRefresh, onUnauthorized });
  callbacks.current = { onRefresh, onUnauthorized };
  useEffect(() => {
    const controller = new AbortController(),
      signal = controller.signal;
    setProgress((previous) => (previous?.botId === botId ? previous : null));
    setConnectedBot(null);
    if (!botId || !visible) return () => controller.abort();
    const live = liveQueries(scope, client);
    // An empty first snapshot has no task transitions to reconcile.
    let signature = '[]';
    const run = async () => {
      let failures = 0;
      while (!signal.aborted) {
        try {
          scope.assertActive();
          const attempt = AbortSignal.any([signal, AbortSignal.timeout(75000)]);
          let opened = false;
          const response = await scope.fetch(`/api/bots/${encodeURIComponent(botId)}/progress`, {
            headers: { Accept: 'text/event-stream' },
            signal: attempt,
          });
          const enhanced = response.headers.get('X-Workspace-Events') === '1';
          if (!enhanced) live.disconnect();
          await readBotProgressStream(response, {
            onChanges: live.apply,
            signal: attempt,
            assertActive: scope.assertActive,
            onProgress: (snapshot) => {
              if (snapshot.botId !== botId) throw new Error('Bot progress scope changed');
              failures = 0;
              const reconcile = enhanced && !opened;
              if (reconcile) live.connect();
              opened = true;
              setConnectedBot(botId);
              setProgress((previous) => retainBotProgress(previous, snapshot));
              const current = JSON.stringify(
                snapshot.tasks.map((task) => [
                  task.id,
                  task.status,
                  task.resumeCount,
                  task.partialReply?.turn,
                ]),
              );
              if (signature !== current) {
                signature = current;
                if (!reconcile) callbacks.current.onRefresh();
              }
            },
            onRefresh: () => callbacks.current.onRefresh(),
            onUnauthorized: () => {
              scope.dispose();
              controller.abort();
              callbacks.current.onUnauthorized();
            },
          });
          if (signal.aborted) return;
          setConnectedBot(null);
          scope.assertActive();
          if (!opened) throw new Error('Empty progress stream');
          // The server rotates healthy streams periodically to rebind session auth.
          await delay(100, signal);
        } catch {
          if (signal.aborted) return;
          setConnectedBot(null);
          try {
            scope.assertActive();
          } catch {
            return;
          }
          live.disconnect();
          // Poll until the read-only stream recovers, including longer deploy gaps.
          failures = Math.min(failures + 1, 8);
          await delay(250 * 2 ** (failures - 1), signal);
        }
      }
    };
    void run().catch(() => {});
    return () => {
      controller.abort();
      live.close();
    };
  }, [botId, scope, visible, client]);
  return {
    progress: progress?.botId === botId ? progress : null,
    connected: connectedBot === botId && !!botId,
  };
}
