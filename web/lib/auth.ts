import { OKTA_SIGN_IN_PATH } from '../../shared/contracts/session.ts';
import { record } from '../../shared/contracts/validation.ts';
import { ApiError } from './api.ts';
import { parseSession } from './session-scope.ts';

type SignInMode = 'team-key' | 'password' | 'oidc' | 'render-okta';

export function consentUrl(value: unknown): string {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new Error('Invalid sign-in address.');
  return url.href;
}

/** Only the initial sign-in and session lifecycle run outside the private query client. */
export function createAuthClient(transport: typeof fetch = fetch) {
  async function request(
    path:
      | '/api/setup'
      | '/api/auth/join'
      | '/login'
      | '/api/auth/config'
      | '/api/auth/login'
      | '/api/auth/logout'
      | '/api/auth/session',
    body?: Record<string, string>,
    signal?: AbortSignal,
  ) {
    const response = await transport(path, {
      mode: 'same-origin',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined
        ? {}
        : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      signal,
    });
    const data = record(await response.json().catch(() => null));
    if (!response.ok) {
      if (response.status === 403)
        throw new ApiError(
          data.code === 'operator_denied'
            ? 'Your account cannot access this Bot Hub. Contact the app owner.'
            : 'Bot Hub access is unavailable.',
          403,
        );
      throw new ApiError(
        typeof data.error === 'string' ? data.error : 'Sign-in request failed.',
        response.status,
      );
    }
    return data;
  }

  return {
    async setup(profile: {
      name: string;
      subject: string;
      code: string;
      company: string;
      provider?: string;
      workspaceId?: string;
    }) {
      const result = await request('/api/setup', profile);
      if (result.ok !== true)
        throw Error(
          'Team setup could not be confirmed. Check your installation before trying again.',
        );
    },
    async join(profile: { name: string; subject: string; invite: string }) {
      const result = await request('/api/auth/join', profile);
      if (result.ok !== true)
        throw Error('Joining the team could not be confirmed. Try signing in with your saved key.');
    },
    async config(): Promise<{
      mode: SignInMode | 'setup';
      invitations?: boolean;
      guided?: boolean;
      needsWorkspace?: boolean;
    }> {
      const { mode, configured, invitations, guided, needsWorkspace } =
        await request('/api/auth/config');
      if (mode === 'setup')
        return guided === true
          ? { mode, guided, needsWorkspace: needsWorkspace === true }
          : { mode };
      if (mode === 'team-key' && configured === true)
        return { mode, invitations: invitations === true };
      if (configured !== true || (mode !== 'password' && mode !== 'oidc' && mode !== 'render-okta'))
        throw new Error('Sign-in configuration is unavailable.');
      return { mode };
    },
    async session(signal: AbortSignal) {
      const data = await request('/api/auth/session', undefined, signal);
      try {
        return parseSession(data);
      } catch {
        throw new ApiError('Could not verify your sign-in. Please try again.', 403);
      }
    },
    async login(mode: SignInMode, password: string): Promise<string | null> {
      if (mode === 'password' || mode === 'team-key') {
        const result = await request('/login', { password });
        if (result.ok !== true) throw new Error('Password sign-in was not confirmed.');
        return null;
      }
      const { authorizationUrl } = await request('/api/auth/login', {});
      if (mode === 'oidc') return consentUrl(authorizationUrl);
      if (authorizationUrl !== OKTA_SIGN_IN_PATH) throw new Error('Invalid sign-in address.');
      return OKTA_SIGN_IN_PATH;
    },
    async logout() {
      const { ok, redirectUrl } = await request('/api/auth/logout', {});
      if (ok !== true) throw new Error('Sign-out could not be confirmed.');
      return redirectUrl === OKTA_SIGN_IN_PATH ? OKTA_SIGN_IN_PATH : null;
    },
  };
}

export const authClient = createAuthClient();
