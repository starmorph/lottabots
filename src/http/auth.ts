import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { verifiedClientAddress } from '../identity/client-address.ts';
import { createOidcIdentity } from '../identity/oidc.ts';
import type { OperatorSession } from '../runtime-types.ts';
import { equal, secret } from '../session.ts';
import type { ConnectorFlow, RouteContext } from './context.ts';
import { ConnectionError } from '../connections/http.ts';
import { connectionFailureReason } from '../../shared/contracts/connection-return.ts';
import { end, json } from './primitives.ts';
export function createOperatorAuth(
  {
    config,
    deps,
    connections,
    requireMembership,
    requestData,
  }: Pick<RouteContext, 'config' | 'deps' | 'connections' | 'requireMembership' | 'requestData'>,
  appOrigin: string,
  endSession: (id: string) => void,
) {
  const cookies = new Map<string, OperatorSession>(),
    failures = new Map<string | undefined, { count: number; until: number }>(),
    connectorFlows = new Map<string, ConnectorFlow>();
  const identity = config.oidc
    ? createOidcIdentity({
        ...config.oidc,
        secureCookies: !!config.secureCookies,
        onSessionEnd: endSession,
        ...deps.identity,
      })
    : null;
  const cookieToken = (req: IncomingMessage) =>
    /(?:^|;\s*)render_bots=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1];
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const connectorCookieName = config.secureCookies
    ? '__Host-render_bots_connector_flow'
    : 'render_bots_connector_flow';
  const flowCookie = (value: string, clear = false) =>
    `${connectorCookieName}=${value}; HttpOnly; SameSite=Lax; Path=/${config.secureCookies ? '; Secure' : ''}${clear ? '; Max-Age=0' : ''}`;
  const operator = (req: IncomingMessage) => {
    if (deps.authenticate) return deps.authenticate(req);
    if (identity) return identity.authenticate(req.headers.cookie || '');
    const token = cookieToken(req),
      s = token ? cookies.get(digest(token)) : null;
    return s && s.expiresAt > Date.now() ? s : null;
  };

  return {
    identity,
    operator,
    connectorFlows,
    flowCookie,

    async handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
      if (path === '/api/auth/config' && req.method === 'GET')
        return json(res, 200, { mode: identity ? 'oidc' : 'password', configured: true });
      if (path === '/api/auth/login' && req.method === 'POST') {
        if (!identity)
          return json(res, 400, { error: 'Use password sign-in for this local configuration.' });
        const result = await identity.beginLogin(req.headers.cookie || '');
        res.setHeader('Set-Cookie', result.setCookie);
        return json(res, 200, { authorizationUrl: result.authorizationUrl });
      }
      if (path === '/api/auth/callback' && req.method === 'GET') {
        if (!identity) return json(res, 404, { error: 'OIDC is not configured.' });
        try {
          const result = await identity.completeLogin({
            callbackUrl: new URL(req.url || '/', appOrigin).href,
            flowCookie: req.headers.cookie || '',
          });
          res.setHeader('Set-Cookie', result.setCookies);
          res.writeHead(303, { Location: '/' });
          return end(res);
        } catch {
          res.setHeader('Set-Cookie', identity.clearFlowCookie());
          res.writeHead(303, { Location: '/?auth_error=sign_in_failed' });
          return end(res);
        }
      }
      if (path === '/api/auth/logout' && req.method === 'POST') {
        if (identity)
          res.setHeader('Set-Cookie', identity.logout(req.headers.cookie || '').setCookies);
        else {
          const token = cookieToken(req),
            session = token ? cookies.get(digest(token)) : null;
          if (session) endSession(session.id);
          if (token) cookies.delete(digest(token));
          res.setHeader(
            'Set-Cookie',
            `render_bots=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${config.secureCookies ? '; Secure' : ''}`,
          );
        }
        return json(res, 200, { ok: true });
      }
      if (path === '/api/connections/callback' && req.method === 'GET') {
        const matches = String(req.headers.cookie || '')
          .split(';')
          .map((s) => s.trim())
          .filter((s) => s.startsWith(`${connectorCookieName}=`));
        const value = matches.length === 1 ? matches[0].slice(connectorCookieName.length + 1) : '';
        const key = digest(value),
          flow = connectorFlows.get(key);
        connectorFlows.delete(key);
        res.setHeader('Set-Cookie', flowCookie('', true));
        try {
          if (!flow || flow.expiresAt <= Date.now() || flow.sessionExpiresAt <= Date.now())
            throw new ConnectionError('expired', 'Expired');
          if (config.tenantScope) {
            const session = await operator(req);
            if (
              !session ||
              session.id !== flow.sessionId ||
              session.userId !== flow.userId ||
              session.workspaceId !== flow.workspaceId
            )
              throw new ConnectionError('expired', 'Expired');
            await requireMembership();
          }
          const connected = await connections.complete({
            callbackUrl: new URL(req.url || '/', appOrigin).href,
            sessionId: flow.sessionId,
            sessionExpiresAt: flow.sessionExpiresAt,
            ...(config.tenantScope ? { ...config.tenantScope, authorize: requireMembership } : {}),
          });
          res.writeHead(303, {
            Location: `/?connection=connected&connection_id=${encodeURIComponent(connected.id)}`,
          });
        } catch (error) {
          const params = new URLSearchParams({
            connection: 'reconnect_required',
            connection_failure:
              error instanceof ConnectionError
                ? connectionFailureReason(error.authorizationFailure ?? error.code)
                : 'failed',
          });
          if (flow) params.set('connection_id', flow.connectionId);
          res.writeHead(303, { Location: `/?${params}` });
        }
        return end(res);
      }
      if (path === '/login' && req.method === 'POST') {
        if (identity)
          return json(res, 403, { error: 'Use OIDC sign-in. Password fallback is disabled.' });
        const input = await requestData(req);
        const ip = verifiedClientAddress(req, config.gatewayClientSecret),
          f = failures.get(ip) || { count: 0, until: 0 };
        if (f.until > Date.now() && f.count >= 10)
          return json(res, 429, { error: 'Too many attempts. Try again in a minute.' });
        if (!equal(input.password, config.password)) {
          failures.set(ip, {
            count: f.until > Date.now() ? f.count + 1 : 1,
            until: Date.now() + 60000,
          });
          return json(res, 401, { error: 'Incorrect password' });
        }
        failures.delete(ip);
        const token = secret();
        cookies.set(digest(token), { id: randomUUID(), expiresAt: Date.now() + 8 * 3600000 });
        res.setHeader(
          'Set-Cookie',
          `render_bots=${token}; HttpOnly; SameSite=Lax; Path=/${config.secureCookies ? '; Secure' : ''}`,
        );
        return json(res, 200, { ok: true });
      }
      return false;
    },
    needsSweep() {
      return !!(cookies.size || connectorFlows.size || failures.size);
    },
    sweep() {
      for (const [key, session] of cookies)
        if (session.expiresAt < Date.now()) {
          cookies.delete(key);
          endSession(session.id);
        }
      for (const [key, flow] of connectorFlows)
        if (flow.expiresAt < Date.now()) connectorFlows.delete(key);
      for (const [key, f] of failures) if (f.until < Date.now()) failures.delete(key);
    },
    close() {
      identity?.close();
      connectorFlows.clear();
      cookies.clear();
      failures.clear();
    },
  };
}
