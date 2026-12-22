import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Authorization } from '../../shared/contracts/entities.ts';
import type { MultiplayerService } from '../multiplayer/service.ts';
import { identifierValue, MultiplayerError } from '../multiplayer/policy.ts';
import { body, json } from './primitives.ts';

export type MultiplayerHttpService = Pick<
  MultiplayerService,
  | 'state'
  | 'directory'
  | 'people'
  | 'settings'
  | 'policy'
  | 'invite'
  | 'respond'
  | 'revokeInvitation'
  | 'revoke'
  | 'join'
  | 'createThread'
  | 'thread'
  | 'message'
  | 'review'
  | 'cancel'
  | 'setArchived'
  | 'participant'
  | 'upload'
  | 'artifact'
>;

export async function input(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw: Buffer;
  try {
    raw = await body(req, 6_000_000);
  } catch {
    throw new MultiplayerError('Request body could not be read or exceeds 6 MB.', 413);
  }
  let value: unknown;
  try {
    value = JSON.parse(raw.toString('utf8') || '{}');
  } catch {
    throw new MultiplayerError('Request body must be valid JSON.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new MultiplayerError('Request body must be an object.');
  return value as Record<string, unknown>;
}
export function routeId(value: string): string {
  try {
    return identifierValue(decodeURIComponent(value));
  } catch {
    throw new MultiplayerError('Invalid route identifier.');
  }
}
export function method(res: ServerResponse, allowed: string): boolean {
  res.setHeader('Allow', allowed);
  return json(res, 405, { error: 'Method not allowed.', code: 'multiplayer_method' });
}

/** The authenticated dispatcher supplies scope; service entry points recheck authorization. */
export async function handleMultiplayer(
  service: MultiplayerHttpService,
  scope: Authorization,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  if (path !== '/api/multiplayer' && !path.startsWith('/api/multiplayer/')) return false;
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (path === '/api/multiplayer')
      return req.method === 'GET' ? json(res, 200, await service.state(scope)) : method(res, 'GET');
    if (path === '/api/multiplayer/directory' || path === '/api/multiplayer/people') {
      if (req.method !== 'GET') return method(res, 'GET');
      const params = new URL(req.url ?? path, 'http://localhost').searchParams;
      const query = params.get('query') ?? '';
      if (query.length > 100)
        throw new MultiplayerError('Search must contain at most 100 characters.');
      return json(
        res,
        200,
        path.endsWith('/directory')
          ? params.has('ownerId')
            ? await service.directory(scope, query, identifierValue(params.get('ownerId')))
            : await service.directory(scope, query)
          : await service.people(scope, query),
      );
    }
    const bot = /^\/api\/multiplayer\/bots\/([^/]+)$/.exec(path);
    if (bot)
      return req.method === 'GET'
        ? json(res, 200, await service.settings(scope, routeId(bot[1])))
        : method(res, 'GET');
    const botAction =
      /^\/api\/multiplayer\/bots\/([^/]+)\/(policy|invitations|join|leave|threads)$/.exec(path);
    if (botAction) {
      if (req.method !== 'POST') return method(res, 'POST');
      const id = routeId(botAction[1]),
        operation = botAction[2],
        data = await input(req);
      if (operation === 'policy') return json(res, 200, await service.policy(scope, id, data));
      if (operation === 'invitations') return json(res, 201, await service.invite(scope, id, data));
      if (operation === 'join') return json(res, 200, await service.join(scope, id));
      if (operation === 'leave')
        return json(res, 200, await service.revoke(scope, id, scope.userId, true));
      return json(res, 201, await service.createThread(scope, id, data));
    }
    const invitation = /^\/api\/multiplayer\/invitations\/([^/]+)\/(respond|revoke)$/.exec(path);
    if (invitation) {
      if (req.method !== 'POST') return method(res, 'POST');
      const id = routeId(invitation[1]),
        data = await input(req);
      return json(
        res,
        200,
        invitation[2] === 'respond'
          ? await service.respond(scope, id, data.action)
          : await service.revokeInvitation(scope, id),
      );
    }
    const member = /^\/api\/multiplayer\/bots\/([^/]+)\/members\/([^/]+)\/revoke$/.exec(path);
    if (member) {
      if (req.method !== 'POST') return method(res, 'POST');
      await input(req);
      return json(res, 200, await service.revoke(scope, routeId(member[1]), routeId(member[2])));
    }
    const thread = /^\/api\/multiplayer\/threads\/([^/]+)$/.exec(path);
    if (thread)
      return req.method === 'GET'
        ? json(res, 200, await service.thread(scope, routeId(thread[1])))
        : method(res, 'GET');
    const threadAction =
      /^\/api\/multiplayer\/threads\/([^/]+)\/(messages|review|cancel|archive|participants|artifacts)$/.exec(
        path,
      );
    if (threadAction) {
      if (req.method !== 'POST') return method(res, 'POST');
      const id = routeId(threadAction[1]),
        operation = threadAction[2],
        data = await input(req);
      if (operation === 'messages') return json(res, 200, await service.message(scope, id, data));
      if (operation === 'review') return json(res, 200, await service.review(scope, id, data));
      if (operation === 'cancel') return json(res, 200, await service.cancel(scope, id, data));
      if (operation === 'archive')
        return json(res, 200, await service.setArchived(scope, id, data));
      if (operation === 'participants')
        return json(res, 200, await service.participant(scope, id, identifierValue(data.userId)));
      return json(res, 201, await service.upload(scope, id, data));
    }
    const participant =
      /^\/api\/multiplayer\/threads\/([^/]+)\/participants\/([^/]+)\/remove$/.exec(path);
    if (participant) {
      if (req.method !== 'POST') return method(res, 'POST');
      await input(req);
      return json(
        res,
        200,
        await service.participant(scope, routeId(participant[1]), routeId(participant[2]), true),
      );
    }
    const artifact = /^\/api\/multiplayer\/threads\/([^/]+)\/artifacts\/([^/]+)$/.exec(path);
    if (artifact) {
      if (req.method !== 'GET') return method(res, 'GET');
      const file = await service.artifact(scope, routeId(artifact[1]), routeId(artifact[2]));
      const filename = file.name.replace(/[^\x20-\x7e]|["\\]/g, '_');
      const encoded = encodeURIComponent(file.name.toWellFormed()).replace(
        /['()*]/g,
        (value) => `%${value.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      res.setHeader(
        'Content-Type',
        /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(file.mime)
          ? file.mime
          : 'application/octet-stream',
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${filename}"; filename*=UTF-8''${encoded}`,
      );
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
      res.setHeader('Content-Length', file.content.length);
      res.end(file.content);
      return true;
    }
    return json(res, 404, {
      error: 'Collaboration endpoint not found.',
      code: 'multiplayer_unavailable',
    });
  } catch (error) {
    if (error instanceof MultiplayerError)
      return json(res, error.status, { error: error.message, code: error.code });
    // Database/provider errors can include names, query values, credentials, or private content.
    return json(res, 500, {
      error: 'Collaboration is temporarily unavailable. Try again.',
      code: 'multiplayer_unavailable',
    });
  }
}
