import { record, isInteger } from '../../shared/contracts/validation.ts';
import type { OidcOptions, IdentityContext, IdentitySession } from './types.ts';
type LoginFlow = {
  browserHash: string;
  state: string;
  nonce: string;
  verifier: string;
  expiresAt: number;
  cancelled: boolean;
  claimed: boolean;
  config?: oidc.Configuration | null;
};
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import * as oidc from 'openid-client';
import { guardedFetch, readJson, publicEndpoint } from '../connections/http.ts';

export class IdentityError extends Error {
  declare code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'IdentityError';
    this.code = code;
  }
}
function fail(code: string, message: string): never {
  throw new IdentityError(code, message);
}
const random = () => randomBytes(32).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const same = (a: unknown, b: unknown) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  a.length === b.length &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
function cookieValue(header: string, name: string) {
  const matches = String(header || '')
    .split(';')
    .map((v) => v.trim())
    .filter((v) => v.startsWith(`${name}=`));
  if (matches.length !== 1) return null;
  const value = matches[0].slice(name.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}
function httpsEndpoint(value: unknown) {
  let url;
  try {
    url = new URL(value as string);
  } catch {
    fail('invalid_config', 'Invalid OIDC endpoint configuration');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search)
    fail('invalid_config', 'OIDC endpoints require HTTPS without credentials, query or fragment');
  try {
    publicEndpoint(url.href);
  } catch {
    fail('invalid_config', 'OIDC endpoints must use public HTTPS addresses');
  }
  return url;
}

/** No storage adapter by design. onSessionEnd must synchronously invalidate the
 * connector credentials owned by the non-secret session.id. Server routes must
 * enforce same-origin POSTs for login/logout and never log callback URLs.
 * authorizeIdentity resolves existing membership; it must not implicitly sign
 * users up. Its session context is a snapshot: callers recheck membership and
 * authorizationVersion on every authenticated request.
 */
export function createOidcIdentity({
  issuer,
  clientId,
  clientSecret,
  redirectUri,
  allowedSubject,
  authorizeIdentity,
  secureCookies = true,
  sessionTtlMs = 60 * 60_000,
  flowTtlMs = 5 * 60_000,
  fetch: fetchImpl = guardedFetch,
  onSessionEnd = () => {},
  now = Date.now,
  maxPending = 64,
  maxSessions = 16,
  maxSessionsPerUser = 4,
  sweepIntervalMs = 30_000,
}: OidcOptions = {}) {
  if (typeof issuer !== 'string') fail('invalid_config', 'Invalid OIDC endpoint configuration');
  const issuerUrl = httpsEndpoint(issuer);
  if (typeof clientId !== 'string' || !clientId.trim() || clientId.length > 2048)
    fail('invalid_config', 'OIDC client ID is required');
  const verifiedClientId = clientId;
  if (clientSecret !== undefined && (!clientSecret.trim() || clientSecret.length > 4096))
    fail('invalid_config', 'Invalid OIDC client secret');
  const method = clientSecret ? 'client_secret_basic' : 'none';
  if (authorizeIdentity !== undefined && typeof authorizeIdentity !== 'function')
    fail('invalid_config', 'OIDC identity authorization must be a function');
  if (
    authorizeIdentity === undefined &&
    (typeof allowedSubject !== 'string' || !allowedSubject || allowedSubject.length > 1024)
  )
    fail('invalid_config', 'OIDC allowed subject or identity authorization is required');
  let redirect;
  try {
    redirect = new URL(redirectUri as string);
  } catch {
    fail('invalid_config', 'Invalid OIDC redirect URI');
  }
  const local =
    redirect.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname);
  if (
    (redirect.protocol !== 'https:' && !local) ||
    redirect.username ||
    redirect.password ||
    redirect.search ||
    redirect.hash ||
    (!secureCookies && !local)
  )
    fail('invalid_config', 'OIDC redirect requires HTTPS or an explicit loopback HTTP origin');
  for (const [value, min, max] of [
    [sessionTtlMs, 1000, 8 * 3600_000],
    [flowTtlMs, 1000, 10 * 60_000],
    [maxPending, 1, 256],
    [maxSessions, 1, 128],
    [maxSessionsPerUser, 1, 128],
    [sweepIntervalMs, 10, 60_000],
  ])
    if (!Number.isSafeInteger(value) || value < min || value > max)
      fail('invalid_config', 'Invalid OIDC lifetime or capacity');
  const sessionCookieName = secureCookies ? '__Host-render_bots_oidc' : 'render_bots_oidc';
  const flowCookieName = secureCookies ? '__Host-render_bots_oidc_flow' : 'render_bots_oidc_flow';
  const cookie = (name: string, value: string, clear = false) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax${secureCookies ? '; Secure' : ''}${clear ? '; Max-Age=0' : ''}`;
  const clearFlowCookie = () => cookie(flowCookieName, '', true);
  const pending = new Map<string, LoginFlow>(),
    sessions = new Map<string, IdentitySession>();
  let closed = false,
    configuration: Promise<oidc.Configuration> | undefined,
    configurationAt = 0;
  const ensureOpen = () => {
    if (closed) fail('identity_closed', 'Identity service is unavailable');
  };
  const endSession = (key: string) => {
    const session = sessions.get(key);
    if (!session) return;
    sessions.delete(key);
    onSessionEnd(session.id);
  };
  const sweep = () => {
    for (const [key, flow] of pending)
      if (flow.expiresAt <= now()) {
        flow.cancelled = true;
        pending.delete(key);
      }
    for (const [key, session] of sessions) if (session.expiresAt <= now()) endSession(key);
  };
  const timer = setInterval(() => {
    try {
      sweep();
    } catch {
      /* Session was already invalidated; never log auth details. */
    }
  }, sweepIntervalMs);
  timer.unref();
  // Library receives only bounded, freshly constructed JSON responses. Even with
  // an injected transport, redirects and failed bodies never reach its errors.
  const boundedFetch: oidc.CustomFetch = async (url, init) => {
    httpsEndpoint(String(url));
    const response = await fetchImpl(url, {
      ...init,
      body:
        init.body instanceof URLSearchParams
          ? init.body.toString()
          : init.body instanceof Uint8Array
            ? Uint8Array.from(init.body)
            : init.body,
      redirect: 'error',
    });
    if (response.status < 200 || response.status >= 300 || response.redirected) {
      await response.body?.cancel();
      fail('provider_error', 'Identity provider request failed');
    }
    const json = await readJson(response, { maxBytes: 256_000 });
    return new Response(JSON.stringify(json), {
      status: response.status,
      headers: { 'content-type': 'application/json' },
    });
  };
  async function getConfiguration() {
    if (!configuration || now() - configurationAt > 10 * 60_000) {
      configurationAt = now();
      configuration = oidc
        .discovery(
          issuerUrl,
          verifiedClientId,
          {
            token_endpoint_auth_method: method,
            id_token_signed_response_alg: 'RS256',
          },
          clientSecret ? oidc.ClientSecretBasic(clientSecret) : oidc.None(),
          {
            [oidc.customFetch]: boundedFetch,
            timeout: 10,
            execute: [oidc.enableNonRepudiationChecks],
          },
        )
        .then((config) => {
          const metadata = config.serverMetadata();
          if (metadata.issuer !== issuer)
            fail('invalid_config', 'OIDC discovery issuer does not match configuration');
          for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'])
            httpsEndpoint(metadata[field]);
          if (
            !metadata.code_challenge_methods_supported?.includes('S256') ||
            !metadata.token_endpoint_auth_methods_supported?.includes(method) ||
            !metadata.response_types_supported?.includes('code') ||
            !metadata.id_token_signing_alg_values_supported?.includes('RS256')
          )
            fail(
              'unsupported_auth',
              'Identity provider must support configured client authentication, code flow, S256 PKCE and RS256',
            );
          return config;
        })
        .catch((error) => {
          configuration = undefined;
          throw error;
        });
    }
    return configuration;
  }
  function cancelBrowserFlow(header: string) {
    const browser = cookieValue(header, flowCookieName);
    if (!browser) return;
    for (const [key, flow] of pending)
      if (same(flow.browserHash, hash(browser))) {
        flow.cancelled = true;
        pending.delete(key);
      }
  }
  return Object.freeze({
    sessionCookieName,
    flowCookieName,
    clearFlowCookie,
    async beginLogin(cookieHeader = '') {
      ensureOpen();
      sweep();
      cancelBrowserFlow(cookieHeader);
      if (pending.size >= maxPending)
        fail('login_busy', 'Too many pending sign-ins; try again shortly');
      const state = random(),
        browser = random();
      const flow: LoginFlow = {
        browserHash: hash(browser),
        state,
        nonce: random(),
        verifier: oidc.randomPKCECodeVerifier(),
        expiresAt: now() + flowTtlMs,
        cancelled: false,
        claimed: false,
      };
      pending.set(hash(state), flow); // Reserve capacity before network awaits.
      try {
        flow.config = await getConfiguration();
        const challenge = await oidc.calculatePKCECodeChallenge(flow.verifier);
        ensureOpen();
        if (flow.cancelled || flow.expiresAt <= now())
          fail('login_expired', 'Sign-in expired; start again');
        const url = oidc.buildAuthorizationUrl(flow.config, {
          redirect_uri: redirect.href,
          response_type: 'code',
          scope: 'openid',
          state,
          nonce: flow.nonce,
          code_challenge: challenge,
          code_challenge_method: 'S256',
        });
        return { authorizationUrl: url.href, setCookie: cookie(flowCookieName, browser) };
      } catch (error) {
        pending.delete(hash(state));
        if (error instanceof IdentityError) throw error;
        fail(
          'provider_unavailable',
          'Could not start sign-in with the configured identity provider',
        );
      }
    },
    async completeLogin({
      callbackUrl,
      flowCookie = '',
    }: { callbackUrl?: string; flowCookie?: string } = {}) {
      ensureOpen();
      sweep();
      let flow: LoginFlow | undefined,
        key: string | undefined,
        claimedByThisCall = false;
      try {
        const url = new URL(callbackUrl as string);
        if (
          url.origin !== redirect.origin ||
          url.pathname !== redirect.pathname ||
          url.username ||
          url.password ||
          url.hash
        )
          fail('invalid_callback', 'Invalid sign-in callback');
        for (const name of ['state', 'code', 'error', 'iss'])
          if (url.searchParams.getAll(name).length > 1)
            fail('invalid_callback', 'Invalid sign-in callback');
        const state = url.searchParams.get('state'),
          browser = cookieValue(flowCookie, flowCookieName);
        if (!state || !browser || state.length > 128)
          fail('invalid_callback', 'Sign-in browser or state did not match');
        key = hash(state);
        flow = pending.get(key);
        if (!flow || flow.claimed || !same(flow.browserHash, hash(browser)))
          fail('invalid_callback', 'Sign-in browser or state did not match');
        flow.claimed = true;
        claimedByThisCall = true; // No automatic retry, including after an uncertain exchange.
        const tokens = await oidc.authorizationCodeGrant(flow.config!, url, {
          expectedState: flow.state,
          expectedNonce: flow.nonce,
          pkceCodeVerifier: flow.verifier,
          idTokenExpected: true,
        });
        const claims = tokens.claims();
        ensureOpen();
        if (flow.cancelled || flow.expiresAt <= now())
          fail('login_expired', 'Sign-in expired; start again');
        if (
          claims?.iss !== issuer ||
          typeof claims?.sub !== 'string' ||
          !claims.sub ||
          claims.sub.length > 1024 ||
          (!authorizeIdentity && claims.sub !== allowedSubject)
        )
          fail('operator_denied', 'This identity is not allowed to use this Bot Hub');
        if (!Number.isFinite(claims.iat) || claims.iat > now() / 1000 + 60)
          fail('sign_in_failed', 'Identity token issue time could not be verified');
        const expiresAt = Math.min(now() + sessionTtlMs, claims.exp * 1000);
        if (!Number.isFinite(expiresAt) || expiresAt <= now())
          fail('login_expired', 'Sign-in expired; start again');
        let identityContext: Partial<IdentityContext> = {};
        if (authorizeIdentity) {
          // Only verified iss/sub reach the trusted membership resolver. Tokens,
          // email/profile claims and callback input never authorize a workspace.
          try {
            const resolved = await authorizeIdentity({ issuer, subject: claims.sub });
            const { userId, workspaceId, authorizationVersion } = record(resolved);
            const validId = (value: unknown): value is string =>
              typeof value === 'string' &&
              value.trim().length > 0 &&
              value.length <= 1024 &&
              !value.includes('\0');
            if (
              !validId(userId) ||
              !validId(workspaceId) ||
              !isInteger(authorizationVersion) ||
              authorizationVersion < 0
            )
              throw new Error('Invalid membership');
            identityContext = { userId, workspaceId, authorizationVersion };
          } catch {
            fail('operator_denied', 'This identity is not allowed to use this Bot Hub');
          }
          ensureOpen();
          if (flow.cancelled || flow.expiresAt <= now() || expiresAt <= now())
            fail('login_expired', 'Sign-in expired; start again');
        }
        sweep();
        if (
          authorizeIdentity &&
          [...sessions.values()].filter((session) => session.userId === identityContext.userId)
            .length >= maxSessionsPerUser
        )
          fail(
            'session_limit',
            'Too many active sessions for this account; sign out of another session',
          );
        if (sessions.size >= maxSessions)
          fail('session_limit', 'Too many active sessions; sign out of another session');
        const bearer = random(),
          session = {
            id: randomUUID(),
            issuer,
            subject: claims.sub,
            expiresAt,
            ...identityContext,
          };
        sessions.set(hash(bearer), session);
        // No token response, ID token, refresh token, code or verifier escapes.
        return {
          session: { ...session },
          setCookies: [cookie(sessionCookieName, bearer), clearFlowCookie()],
        };
      } catch (error) {
        if (error instanceof IdentityError) throw error;
        fail('sign_in_failed', 'Sign-in could not be verified; start again');
      } finally {
        if (claimedByThisCall && flow && key) {
          pending.delete(key);
          flow.verifier = '';
          flow.nonce = '';
          flow.config = null;
        }
      }
    },
    authenticate(cookieHeader: string) {
      if (closed) return null;
      sweep();
      const bearer = cookieValue(cookieHeader, sessionCookieName);
      const session = bearer && sessions.get(hash(bearer));
      return session ? { ...session } : null;
    },
    revokeUser(userId: string) {
      if (typeof userId !== 'string' || !userId || userId.length > 1024)
        fail('invalid_user', 'Invalid user ID');
      const keys = [...sessions]
        .filter(([, session]) => session.userId === userId)
        .map(([key]) => key);
      let cleanupFailed = false;
      for (const key of keys) {
        try {
          endSession(key);
        } catch {
          cleanupFailed = true;
        }
      }
      if (cleanupFailed)
        fail(
          'session_cleanup_failed',
          'Identity sessions were revoked, but connection cleanup failed',
        );
      return keys.length;
    },
    logout(cookieHeader: string) {
      cancelBrowserFlow(cookieHeader);
      const bearer = cookieValue(cookieHeader, sessionCookieName);
      if (bearer) endSession(hash(bearer));
      return { setCookies: [cookie(sessionCookieName, '', true), clearFlowCookie()] };
    },
    close() {
      closed = true;
      clearInterval(timer);
      for (const flow of pending.values()) flow.cancelled = true;
      pending.clear();
      configuration = undefined;
      for (const key of [...sessions.keys()]) endSession(key);
    },
  });
}
