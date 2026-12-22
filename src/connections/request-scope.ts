import { AsyncLocalStorage } from 'node:async_hooks';
import { ConnectionError } from './http.ts';
import type { ConnectionFetch } from './types.ts';

type Scope = { started: boolean; closed: boolean; onStart: () => void };
const current = new AsyncLocalStorage<Scope>();

/** One connector call's view of its own network requests. A call counts as sent
 * only once a request starts, and a settled call can never start one. */
export type RequestScope = {
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Settle the call. Returns whether a request had already started. */
  close(): boolean;
};

export function requestScope(onStart: () => void): RequestScope {
  const scope: Scope = { started: false, closed: false, onStart };
  return {
    // async turns a synchronous client throw into a rejection inside the scope.
    run: (fn) => current.run(scope, async () => fn()),
    close: () => {
      scope.closed = true;
      return scope.started;
    },
  };
}

/** Wraps the fetch a client sends through, so the active call learns the moment
 * a request leaves and a call already reported as not sent cannot send later.
 * Requests outside a call (connection checks, tool discovery) pass through. */
export function trackRequests(fetch: ConnectionFetch): ConnectionFetch {
  return (url, init) => {
    const scope = current.getStore();
    if (scope) {
      if (scope.closed)
        return Promise.reject(
          new ConnectionError(
            'not_sent',
            'This connector call had already ended, so its request was not sent.',
          ),
        );
      if (!scope.started) {
        scope.started = true;
        scope.onStart();
      }
    }
    return fetch(url, init);
  };
}
