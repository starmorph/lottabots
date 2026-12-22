import type { IncomingMessage, ServerResponse } from 'node:http';
import { sessionHeader } from '../../shared/contracts/session.ts';
import type { OperatorSession } from '../runtime-types.ts';

export function privateResponseHeaders(res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' blob: https:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
}

export function acceptsOperatorRequest(
  req: Pick<IncomingMessage, 'method' | 'headers'>,
  path: string,
  origins: readonly string[],
) {
  if (req.method === 'GET' || (!path.startsWith('/api/') && path !== '/login')) return true;
  const origin = req.headers.origin;
  return !!origin && origins.includes(origin) && req.headers['content-type'] === 'application/json';
}

export function matchesOperatorSession(
  headers: IncomingMessage['headers'],
  session: OperatorSession,
) {
  const identity = headers['x-render-bots-session'];
  return (
    identity === undefined ||
    identity ===
      sessionHeader(
        session.userId ?? 'local',
        session.workspaceId ?? 'local',
        session.authorizationVersion ?? 0,
      )
  );
}
