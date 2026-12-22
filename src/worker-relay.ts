import { readResponseJson } from './http/response-body.ts';
import { record } from '../shared/contracts/validation.ts';
import { callbackOrigin } from './tenancy/workflow-callback.ts';
import { workspacePrefix, workspaceSecret } from './tenancy/capability.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { logCallbackFailure } from './worker-relay-diagnostics.ts';
import { TOOL_DEADLINE_MS, TOOL_RELAY_MARGIN_MS } from './connections/limits.ts';

export class WorkerRelayError extends Error {
  readonly kind: 'network' | 'timeout' | 'http' | 'invalid_response';
  readonly httpStatus?: number;
  constructor(
    kind: WorkerRelayError['kind'],
    httpStatus?: number,
    message = `Worker callback failed (${kind}${httpStatus ? `, HTTP ${httpStatus}` : ''})`,
  ) {
    super(message);
    this.name = 'WorkerRelayError';
    this.kind = kind;
    this.httpStatus = httpStatus;
  }
}

/** Abandoning a relay turns its outcome unknown, so a tool relay waits past the
 * web service's own deadline and only fires when the web service stops responding. */
export function relayTimeoutMs(op: string): number {
  if (op === 'tool') return TOOL_DEADLINE_MS + TOOL_RELAY_MARGIN_MS;
  return op === 'action' ? 20_000 : 15_000;
}

export async function relay<T = Record<string, unknown>>(
  sessionId: string,
  op = '',
  value?: unknown,
  scope?: unknown,
  { env = process.env, request = fetch } = {},
): Promise<T> {
  const url = `${callbackOrigin(env, scope, sessionId)}${scope ? workspacePrefix(scope) : ''}/internal/${sessionId}${op ? (op.startsWith('?') ? op : `/${op}`) : ''}`;
  const init: RequestInit = {
    redirect: 'error',
    method: value === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${scope ? workspaceSecret(env.BRIDGE_SECRET!, scope) : env.BRIDGE_SECRET}`,
      'Content-Type': 'application/json',
    },
    body: value === undefined ? undefined : JSON.stringify(value),
  };
  // This POST carries worker authorization but only reads task state. A brief
  // gateway outage must not turn a confirmed computer start into an unknown
  // action. All writes, claims and recovery acknowledgements remain single-shot.
  const contextRead = /^tasks\/[a-f0-9-]{36}$/.test(sessionId) && op === 'context';
  let r: Response;
  for (let attempt = 0; ; attempt++) {
    try {
      r = await request(url, {
        ...init,
        signal: AbortSignal.timeout(relayTimeoutMs(op)),
      });
    } catch (error) {
      if (!contextRead || attempt >= 3)
        throw new WorkerRelayError(
          ['TimeoutError', 'AbortError'].includes(String(record(error).name))
            ? 'timeout'
            : 'network',
        );
      await sleep(250 * 2 ** attempt);
      continue;
    }
    if (!contextRead || ![502, 503, 504].includes(r.status) || attempt >= 3) break;
    await r.body?.cancel();
    await sleep(250 * 2 ** attempt);
  }
  if (!r.ok) {
    logCallbackFailure(
      'http',
      r,
      sessionId,
      op,
      typeof init.body === 'string' ? init.body : undefined,
    );
    const info = record(await readResponseJson(r, 16_384).catch(() => ({})));
    throw new WorkerRelayError(
      'http',
      r.status,
      typeof info.error === 'string' ? info.error : `Relay returned HTTP ${r.status}`,
    );
  }
  try {
    return (await r.json()) as T;
  } catch {
    logCallbackFailure(
      'invalid_response',
      r,
      sessionId,
      op,
      typeof init.body === 'string' ? init.body : undefined,
    );
    throw new WorkerRelayError('invalid_response', r.status);
  }
}
