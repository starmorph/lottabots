import type {SessionScope} from '../../lib/session-scope'
import { ConnectionActionError } from './contracts'

/** No automatic retries: a lost mutation response may still represent a completed action. */
export function createConnectionRequest(scope:SessionScope){return async function connectionRequest<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response
  try {
    response = await scope.fetch(`/api${path}`, {
      method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', signal,
      headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new ConnectionActionError(body === undefined ? 'Could not load connections. Check your connection and refresh.' : 'The result could not be confirmed. Refresh connection status before trying again.', 'unconfirmed')
  }
  if (response.status === 401) throw new ConnectionActionError('Sign in again to manage connections.', 'auth_required')
  let result: Record<string, unknown>
  try { result = await response.json();scope.assertActive() } catch (error) {
    scope.assertActive()
    throw new ConnectionActionError('The server returned an unreadable response. Refresh connection status before trying again.', 'unconfirmed')
  }
  if (!response.ok) {
    throw new ConnectionActionError(
      typeof result.error === 'string' ? result.error : 'The request could not be completed. Refresh status before trying again.',
      typeof result.code === 'string' ? result.code : undefined,
      typeof result.authorizationOrigin === 'string' ? result.authorizationOrigin : undefined,
    )
  }
  return result as T
}
}

export function displayEndpoint(value: string) {
  try { const url = new URL(value); return `${url.origin}${url.pathname}` } catch { return 'Endpoint unavailable' }
}
export function validHttpsEndpoint(value: string) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash } catch { return false }
}
