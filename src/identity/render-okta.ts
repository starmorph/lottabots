import { record, isInteger } from '../../shared/contracts/validation.ts';
import type { OktaOptions, IdentitySession } from './types.ts';
import type { IncomingMessage } from 'node:http';
type ProxyRequest = Pick<IncomingMessage, 'rawHeaders'> & {
  headers: IncomingMessage['headers'] | Headers;
};
type CachedIdentity = {
  expiresAt: number;
  subject: string | null;
  displayName?: string;
  checkedAt: number;
  session: IdentitySession | null;
  revoked: boolean;
};
import { createHash, randomUUID } from 'node:crypto';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import { guardedFetch, readJson } from '../connections/http.ts';
import { IdentityError } from './oidc.ts';

export const RENDER_OKTA_ISSUER = 'https://proxy-issuer.example';
const keysUrl = `${RENDER_OKTA_ISSUER}/oauth2/v1/keys`,
  userinfoUrl = `${RENDER_OKTA_ISSUER}/oauth2/v1/userinfo`;
const validId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.length <= 1024 &&
  !value.includes('\0');
function fail(code: string): never {
  throw new IdentityError(
    code,
    code === 'operator_denied'
      ? 'Your account has not been granted access to this Bot Hub.'
      : 'Render sign-in could not be verified.',
  );
}
function forwardedToken(req: ProxyRequest) {
  const headers = req?.headers;
  // Node normally combines duplicate headers. Reject arrays, comma-joined tokens,
  // and explicit duplicate raw headers rather than choosing one bearer.
  if (
    req?.rawHeaders?.filter(
      (value, index) => index % 2 === 0 && value.toLowerCase() === 'x-forwarded-access-token',
    ).length > 1
  )
    fail('sign_in_failed');
  const value =
    headers instanceof Headers
      ? headers.get('x-forwarded-access-token')
      : headers?.['x-forwarded-access-token'];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 16384 || !/^[-\w]+\.[-\w]+\.[-\w]+$/.test(value))
    fail('sign_in_failed');
  return value;
}
const fingerprint = (token: string) => createHash('sha256').update(token).digest('hex');

/** Render's platform proxy owns OAuth and its client secret. This adapter only
 * accepts verified access tokens for this client and uses userinfo.sub for the
 * persisted identity. Token sub can be an email; it never selects a workspace.
 * No raw token, refresh token or client secret is retained or returned.
 */
export function createRenderOktaIdentity({
  clientId,
  authorizeIdentity,
  fetch: fetchImpl = guardedFetch,
  onSessionEnd = () => {},
  now = Date.now,
  maxSessions = 128,
  userinfoTtlMs = 60_000,
  sweepIntervalMs = 30_000,
}: OktaOptions = {}) {
  if (!validId(clientId) || typeof authorizeIdentity !== 'function')
    throw new IdentityError(
      'invalid_config',
      'Render Okta requires a client ID and membership resolver',
    );
  for (const [value, min, max] of [
    [maxSessions, 1, 1024],
    [userinfoTtlMs, 0, 60_000],
    [sweepIntervalMs, 10, 60_000],
  ])
    if (!Number.isSafeInteger(value) || value < min || value > max)
      throw new IdentityError('invalid_config', 'Invalid Render Okta cache bounds');
  let closed = false,
    generation = 0;
  const sessions = new Map<string, CachedIdentity>(),
    inflight = new Map<string, Promise<{ subject: string; displayName: string }>>();
  async function boundedJson(url: string, init: RequestInit = {}) {
    if (![keysUrl, userinfoUrl].includes(String(url))) fail('sign_in_failed');
    const response = await fetchImpl(url, {
      ...init,
      redirect: 'error',
      signal: init.signal || AbortSignal.timeout(10_000),
    });
    if (response.status !== 200 || response.redirected) {
      await response.body?.cancel().catch(() => {});
      fail('sign_in_failed');
    }
    return record(await readJson(response, { maxBytes: 256_000 }));
  }
  const jwks = createRemoteJWKSet(new URL(keysUrl), {
    timeoutDuration: 10_000,
    cacheMaxAge: 5 * 60_000,
    cooldownDuration: 30_000,
    [customFetch]: async (url, init) =>
      new Response(JSON.stringify(await boundedJson(url, init)), {
        headers: { 'content-type': 'application/json' },
      }),
  });
  function end(entry: CachedIdentity) {
    if (entry.session) {
      const id = entry.session.id;
      entry.session = null;
      onSessionEnd(id);
    }
  }
  function sweep() {
    for (const [key, entry] of sessions)
      if (entry.expiresAt <= now()) {
        sessions.delete(key);
        end(entry);
      }
  }
  const timer = setInterval(() => {
    try {
      sweep();
    } catch {
      /* Already invalidated; no auth details in logs. */
    }
  }, sweepIntervalMs);
  timer.unref();
  async function authenticate(
    req: ProxyRequest,
    includeCompany = false,
  ): Promise<(IdentitySession & { companyId?: string }) | null> {
    if (closed) return null;
    let key;
    const startedGeneration = generation;
    try {
      const token = forwardedToken(req);
      if (!token) return null;
      sweep();
      const { payload } = await jwtVerify(token, jwks, {
        issuer: RENDER_OKTA_ISSUER,
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'iat', 'sub', 'cid'],
        currentDate: new Date(now()),
      });
      if (
        payload.cid !== clientId ||
        !validId(payload.sub) ||
        !isInteger(payload.iat) ||
        payload.iat > now() / 1000 + 60 ||
        !isInteger(payload.exp) ||
        payload.exp * 1000 <= now()
      )
        fail('sign_in_failed');
      if (closed) return null;
      key = fingerprint(token);
      let entry = sessions.get(key);
      if (!entry) {
        if (sessions.size >= maxSessions) fail('session_limit');
        entry = {
          expiresAt: payload.exp * 1000,
          subject: null,
          checkedAt: 0,
          session: null,
          revoked: false,
        };
        sessions.set(key, entry);
      }
      if (entry.revoked) fail('sign_in_failed');
      if (!entry.subject || now() - entry.checkedAt >= userinfoTtlMs) {
        let pending = inflight.get(key);
        if (!pending) {
          pending = boundedJson(userinfoUrl, {
            headers: { Authorization: `Bearer ${token}` },
          }).then((info) => {
            if (!validId(info?.sub)) fail('sign_in_failed');
            const name = [info.name, info.email].find(
              (value) =>
                typeof value === 'string' &&
                value.trim() &&
                value.length <= 100 &&
                !value.includes('\0'),
            );
            return {
              subject: info.sub,
              displayName: typeof name === 'string' ? name.trim() : 'Render user',
            };
          });
          inflight.set(key, pending);
        }
        let profile;
        try {
          profile = await pending;
        } finally {
          if (inflight.get(key) === pending) inflight.delete(key);
        }
        if (entry.subject && entry.subject !== profile.subject) fail('sign_in_failed');
        entry.subject = profile.subject;
        entry.displayName = profile.displayName;
        entry.checkedAt = now();
      }
      if (
        closed ||
        generation !== startedGeneration ||
        sessions.get(key) !== entry ||
        entry.revoked ||
        entry.expiresAt <= now()
      )
        fail('sign_in_failed');
      let context;
      try {
        context = record(
          await authorizeIdentity!(
            {
              issuer: RENDER_OKTA_ISSUER,
              subject: entry.subject!,
              displayName: entry.displayName,
            },
            { returning: !!entry.session, includeCompany },
          ),
        );
      } catch {
        fail('operator_denied');
      }
      if (
        !validId(context?.userId) ||
        !validId(context?.workspaceId) ||
        !isInteger(context?.authorizationVersion) ||
        context.authorizationVersion < 1
      )
        fail('operator_denied');
      if (
        closed ||
        generation !== startedGeneration ||
        sessions.get(key) !== entry ||
        entry.revoked ||
        entry.expiresAt <= now()
      )
        fail('sign_in_failed');
      const activeSession = entry.session;
      if (
        activeSession &&
        (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
          (field) => activeSession[field] !== context[field],
        )
      ) {
        entry.revoked = true;
        end(entry);
        fail('operator_denied');
      }
      if (!entry.session)
        entry.session = {
          id: randomUUID(),
          issuer: RENDER_OKTA_ISSUER,
          subject: entry.subject!,
          userId: context.userId,
          workspaceId: context.workspaceId,
          authorizationVersion: context.authorizationVersion,
          expiresAt: entry.expiresAt,
        };
      // Company membership belongs to this delivery only. Never cache it with the token.
      return includeCompany && typeof context.companyId === 'string'
        ? { ...entry.session, companyId: context.companyId }
        : { ...entry.session };
    } catch (error) {
      if (key) {
        const entry = sessions.get(key);
        if (entry) {
          if (!entry.revoked) sessions.delete(key);
          try {
            end(entry);
          } catch {}
        }
      }
      if (error instanceof IdentityError) throw error;
      fail('sign_in_failed');
    }
  }
  return Object.freeze({
    mode: 'render-okta',
    authenticate,
    logout(req: ProxyRequest) {
      generation++;
      const token = forwardedToken(req),
        entry = token && sessions.get(fingerprint(token));
      if (entry) {
        entry.revoked = true;
        end(entry);
      }
      return { setCookies: [] };
    },
    revokeUser(userId: string) {
      if (!validId(userId)) throw new IdentityError('invalid_user', 'Invalid user ID');
      generation++;
      let count = 0;
      for (const entry of sessions.values())
        if (entry.session?.userId === userId) {
          entry.revoked = true;
          count++;
          end(entry);
        }
      return count;
    },
    close() {
      closed = true;
      clearInterval(timer);
      const entries = [...sessions.values()];
      sessions.clear();
      inflight.clear();
      for (const entry of entries) {
        entry.revoked = true;
        end(entry);
      }
    },
  });
}
