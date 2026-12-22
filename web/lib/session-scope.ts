import { sessionHeader } from '../../shared/contracts/session.ts';
import { record, isInteger } from '../../shared/contracts/validation.ts';
import { ApiError } from './api.ts';

export type SessionIdentity = {
  teamInvitations?: boolean;
  user: { id: string; label: string };
  workspaceId: string;
  authorizationVersion: number;
};
export function parseSession(value: unknown): SessionIdentity {
  const { user, workspaceId, authorizationVersion, teamInvitations } = record(value);
  const { id, label } = record(user);
  if (
    typeof id !== 'string' ||
    !id ||
    typeof label !== 'string' ||
    typeof workspaceId !== 'string' ||
    !workspaceId ||
    !isInteger(authorizationVersion) ||
    authorizationVersion < 0
  )
    throw new Error('Invalid sign-in response');
  return {
    user: { id, label },
    workspaceId,
    authorizationVersion,
    ...(teamInvitations === true ? { teamInvitations: true } : {}),
  };
}
export const sessionKey = (s: SessionIdentity) =>
  sessionHeader(s.user.id, s.workspaceId, s.authorizationVersion);

/** A request belongs to the identity that created it, even after an awaited file read. */
export function createSessionScope(
  identity: SessionIdentity,
  onUnauthorized: () => void,
  transport: typeof fetch = fetch,
) {
  const controller = new AbortController(),
    key = sessionKey(identity);
  const assertActive = () => controller.signal.throwIfAborted();
  const dispose = () => controller.abort(new DOMException('Your sign-in changed.', 'AbortError'));
  const request = async (path: string, init: RequestInit = {}) => {
    assertActive();
    // Only application API calls can carry the identity header. URL parsing
    // normalizes encoded parent segments before the path check.
    if (
      !path.startsWith('/api/') ||
      !new URL(path, 'https://local.invalid').pathname.startsWith('/api/')
    )
      throw new Error('Invalid private API path');
    const headers = new Headers(init.headers);
    headers.set('X-Render-Bots-Session', key);
    const response = await transport(path, {
      ...init,
      headers,
      mode: 'same-origin',
      redirect: 'error',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal,
    });
    assertActive();
    if (response.status === 401) {
      dispose();
      onUnauthorized();
      throw new ApiError('Sign in to your Bot Hub again.', 401);
    }
    if (response.status === 403) {
      const data: unknown = await response
        .clone()
        .json()
        .catch(() => null);
      assertActive();
      if (record(data).code === 'operator_denied') {
        dispose();
        onUnauthorized();
        throw new ApiError('Your Bot Hub access is no longer available.', 403);
      }
    }
    return response;
  };
  const json = async <T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> => {
    const response = await request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const data = await response.json().catch((error: unknown) => {
      assertActive();
      // Gateways can return HTML or an empty body. Preserve the HTTP failure status.
      if (!response.ok) throw new ApiError('Request failed', response.status);
      throw error;
    });
    assertActive();
    if (!response.ok) {
      const error = record(data).error;
      throw new ApiError(
        typeof error === 'string' && error ? error : 'Request failed',
        response.status,
      );
    }
    return data;
  };
  const blob = async (path: string, signal?: AbortSignal) => {
    const response = await request(path, { signal });
    if (!response.ok) throw new ApiError('Could not load this file.', response.status);
    const data = await response.blob();
    assertActive();
    return data;
  };
  return { identity, key, assertActive, dispose, fetch: request, json, blob };
}
export type SessionScope = ReturnType<typeof createSessionScope>;
