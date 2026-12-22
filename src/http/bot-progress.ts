import { randomInt } from 'node:crypto';
import type { Change, WorkspaceChanges } from '../storage/live-changes.ts';
import { streamChanges, visibleChanges } from './stream-changes.ts';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { BOT_PROGRESS_MAX_BYTES, type BotProgress } from '../../shared/contracts/bot-progress.ts';
import type { OperatorSession } from '../runtime-types.ts';

type Subscription = { sessionId: string; abort: AbortController; response: ServerResponse };
type Dependencies = {
  read: (botId: string) => Promise<BotProgress>;
  authorize: (
    request: IncomingMessage,
    session: OperatorSession,
    includeCompany: boolean,
  ) => Promise<boolean | { companyId?: string }>;
  changes: WorkspaceChanges;
  lifetimeMs?: number;
};

/** A bounded, read-only stream of persisted task projections. No provider event
 * or uncommitted result can enter this channel. Private workspace reads remain
 * on the application's current coordinator and session. */
export function createBotProgressStreams({ read, authorize, changes, lifetimeMs }: Dependencies) {
  const subscriptions = new Set<Subscription>();
  let closed = false;
  const stop = (subscription: Subscription) => {
    subscription.abort.abort();
    subscription.response.end();
    subscriptions.delete(subscription);
  };
  return {
    endSession: (sessionId: string) => {
      for (const subscription of subscriptions)
        if (subscription.sessionId === sessionId) stop(subscription);
    },
    close: () => {
      closed = true;
      for (const subscription of subscriptions) stop(subscription);
    },
    async serve(
      request: IncomingMessage,
      response: ServerResponse,
      botId: string,
      session: OperatorSession,
    ) {
      if (closed) throw new Error('Progress stream is unavailable');
      if ([...subscriptions].filter((value) => value.sessionId === session.id).length >= 4) {
        response.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '5' });
        response.end(JSON.stringify({ error: 'Too many progress streams' }));
        return;
      }
      if (!(await authorize(request, session, false))) {
        response.writeHead(401, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'Sign in to LottaBots' }));
        return;
      }
      // Establish bot ownership and initial data before committing SSE headers.
      const pending = streamChanges(changes);
      try {
        let snapshot = await read(botId);
        if (!(await authorize(request, session, false))) {
          response.writeHead(401, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: 'Your sign-in changed' }));
          return;
        }
        if (request.aborted || response.destroyed) return;
        // Authorization/read await external work; shutdown and concurrent opens may
        // have changed admission while they were pending. Reserve synchronously.
        if (closed) {
          response.writeHead(503);
          response.end();
          return;
        }
        if ([...subscriptions].filter((value) => value.sessionId === session.id).length >= 4) {
          response.writeHead(429, { 'Retry-After': '5' });
          response.end();
          return;
        }
        const subscription: Subscription = {
          sessionId: session.id,
          abort: new AbortController(),
          response,
        };
        const signal = subscription.abort.signal;
        subscriptions.add(subscription);
        const close = () => stop(subscription);
        response.once('close', close);
        request.once('aborted', close);
        const lifetime = setTimeout(
          close,
          // Spread reauthentication after a deploy or simultaneous tab opens.
          Math.min(
            lifetimeMs ?? randomInt(50_000, 60_001),
            Math.max(1, session.expiresAt - Date.now()),
          ),
        );
        lifetime.unref();
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          'X-Accel-Buffering': 'no',
          Connection: 'keep-alive',
          'X-Workspace-Events': '1',
        });
        response.flushHeaders();
        const send = async (event: string, data: string) => {
          signal.throwIfAborted();
          const frame = `event: ${event}\ndata: ${data}\n\n`;
          if (Buffer.byteLength(frame) > BOT_PROGRESS_MAX_BYTES)
            throw new Error('Progress snapshot exceeds limit');
          if (!response.write(frame)) await once(response, 'drain', { signal });
        };
        let previous = '',
          lastDelivery = 0;
        try {
          let updates: Change[] = [];
          while (!signal.aborted) {
            const encoded = JSON.stringify(snapshot);
            const deliver = encoded !== previous || Date.now() - lastDelivery >= 15_000;
            // The first snapshot was authorized immediately before writing the headers.
            // Never share that decision across asynchronous reads or backpressure.
            if (deliver) {
              if (previous && !(await authorize(request, session, false))) {
                await send('session-invalid', '{}');
                break;
              }
              await send('progress', encoded);
              previous = encoded;
              lastDelivery = Date.now();
            }
            if (updates.length) {
              const access = await authorize(
                request,
                session,
                updates.some((item) => typeof item !== 'string'),
              );
              if (!access) {
                await send('session-invalid', '{}');
                break;
              }
              const allowed = visibleChanges(
                updates,
                typeof access === 'object' ? access.companyId : undefined,
              );
              if (allowed.length) await send('changes', JSON.stringify(allowed));
            }
            await pending.wait(Math.max(0, lastDelivery + 15000 - Date.now()), signal);
            await sleep(60, undefined, { signal });
            const batch = pending.drain();
            updates = batch.filter((topic) => topic !== 'progress');
            if (batch.includes('progress') || Date.now() - lastDelivery >= 15000)
              snapshot = await read(botId);
          }
        } catch {
          if (!signal.aborted && !response.destroyed) {
            // No raw authorization/storage error is disclosed. The browser refreshes
            // canonical state and retries only this read-only stream.
            try {
              const authorized = await authorize(request, session, false).catch(() => false);
              await send(authorized ? 'refresh' : 'session-invalid', '{}');
            } catch {
              /* Connection is gone. */
            }
          }
        } finally {
          clearTimeout(lifetime);
          response.off('close', close);
          request.off('aborted', close);
          stop(subscription);
        }
      } finally {
        pending.close();
      }
    },
  };
}
