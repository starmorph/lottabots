import { linkDigest } from '../installation/http.ts';
import type { TeamClient } from '../installation/client.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Authorization } from '../../shared/contracts/entities.ts';
import { record } from '../../shared/contracts/validation.ts';
import type { TenancyStore } from '../tenancy/store.ts';
import { data, json } from '../http/primitives.ts';
import { verifiedClientAddress } from './client-address.ts';

// Reserved for locally generated, random 256-bit keys. Never accept human passwords here.
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const random = () => randomBytes(32).toString('base64url');
export function issueTeamKey() {
  return 'rbk_' + random();
}
export function teamIdentity(value: unknown) {
  if (typeof value !== 'string' || !/^rbk_[a-zA-Z0-9_-]{43}$/.test(value))
    throw new Error('Invalid member key');
  return { issuer: 'https://team-key.invalid', subject: digest(value) };
}
type Session = Authorization & { id: string; expiresAt: number };
export function createTeamIdentity(
  tenancy: TenancyStore,
  options: {
    secureCookies?: boolean;
    service?: TeamClient;
    gatewayClientSecret?: string;
    onEnd: (id: string) => Promise<void>;
  },
) {
  const sessions = new Map<string, Session>();
  const attempts = new Map<string, { count: number; until: number }>();
  const name = options.secureCookies ? '__Host-bots_team' : 'bots_team';
  const cookie = (v: string) =>
    name +
    '=' +
    v +
    '; HttpOnly; SameSite=Lax; Path=/' +
    (options.secureCookies ? '; Secure' : '') +
    (v ? '' : '; Max-Age=0');
  const token = (req: IncomingMessage) => {
    const values = req.headers.cookie
      ?.split(';')
      .map((x) => x.trim())
      .filter((x) => x.startsWith(name + '='));
    return values?.length === 1 ? digest(values[0].slice(name.length + 1)) : '';
  };
  function remove(key: string) {
    const session = sessions.get(key);
    sessions.delete(key);
    if (session)
      void options.onEnd(session.id).catch(() => console.error('Session cleanup failed'));
  }
  function sweep() {
    for (const [id, s] of sessions) if (s.expiresAt <= Date.now()) remove(id);
    for (const [id, a] of attempts) if (a.until <= Date.now()) attempts.delete(id);
  }
  let closed = false;
  return {
    sweep,
    authenticate(req: IncomingMessage) {
      const session = sessions.get(token(req));
      return session && session.expiresAt > Date.now() ? { ...session } : null;
    },
    async handle(req: IncomingMessage, res: ServerResponse, path: string) {
      if (path === '/api/auth/config' && req.method === 'GET')
        return json(res, 200, {
          mode: 'team-key',
          configured: true,
          invitations: !!options.service,
        });
      if (path === '/api/auth/logout' && req.method === 'POST') {
        remove(token(req));
        res.setHeader('Set-Cookie', cookie(''));
        return json(res, 200, { ok: true });
      }
      if (path === '/api/auth/login' || path === '/api/auth/callback')
        return json(res, 404, { error: 'SSO disabled' });
      const joining = path === '/api/auth/join' && options.service;
      if ((!joining && path !== '/login') || req.method !== 'POST') return false;
      sweep();
      const address = verifiedClientAddress(req, options.gatewayClientSecret);
      const prior = attempts.get(address);
      if ((prior && prior.count >= 10) || (!prior && attempts.size >= 1024))
        return json(res, 429, { error: 'Try again in a minute.' });
      attempts.set(address, {
        count: (prior?.count ?? 0) + 1,
        until: prior?.until ?? Date.now() + 60000,
      });
      if (joining) {
        if (sessions.has(token(req)))
          return json(res, 409, { error: 'Sign out before accepting an invitation.' });
        try {
          const { invite, name, subject } = record(await data(req, 2048));
          const result = await joining({
            action: 'accept',
            digest: linkDigest(invite),
            name,
            subject,
          });
          if (result.ok !== true) throw Error('Invalid invite');
          return json(res, 200, { ok: true });
        } catch {
          return json(res, 400, {
            error:
              'Could not accept this link. It may have expired or already been used. Try signing in with your saved key or ask the owner for a new link.',
          });
        }
      }
      let scope: Authorization;
      try {
        scope = await tenancy.resolveIdentity(teamIdentity(record(await data(req, 1024)).password));
      } catch {
        return json(res, 401, { error: 'Invalid or revoked member key.' });
      }
      if (closed) return json(res, 503, { error: 'Session service unavailable' });
      remove(token(req));
      if (
        sessions.size >= 128 ||
        [...sessions.values()].filter((s) => s.userId === scope.userId).length >= 4
      )
        return json(res, 429, { error: 'Session limit reached. Sign out of another browser.' });
      const raw = random();
      sessions.set(digest(raw), { ...scope, id: randomUUID(), expiresAt: Date.now() + 3600000 });
      res.setHeader('Set-Cookie', cookie(raw));
      return json(res, 200, { ok: true });
    },
    revokeUser(userId: string) {
      for (const [id, session] of sessions) if (session.userId === userId) remove(id);
    },
    close() {
      closed = true;
      attempts.clear();
      for (const id of sessions.keys()) remove(id);
    },
  };
}
