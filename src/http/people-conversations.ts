import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Authorization } from '../../shared/contracts/entities.ts';
import type { PeopleConversations } from '../multiplayer/conversations.ts';
import { MultiplayerError } from '../multiplayer/policy.ts';
import { input, method, routeId } from './multiplayer.ts';
import { json } from './primitives.ts';

export type PeopleConversationHttpService = Pick<
  PeopleConversations,
  | 'list'
  | 'create'
  | 'conversation'
  | 'message'
  | 'read'
  | 'typing'
  | 'candidates'
  | 'addBot'
  | 'removeBot'
>;
const ROOT = '/api/multiplayer/conversations';

/** The authenticated dispatcher supplies scope; every service entry point rechecks membership. */
export async function handlePeopleConversations(
  service: PeopleConversationHttpService,
  scope: Authorization,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  if (path !== ROOT && !path.startsWith(`${ROOT}/`)) return false;
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (path === ROOT) {
      if (req.method === 'GET') return json(res, 200, await service.list(scope));
      if (req.method === 'POST')
        return json(res, 201, await service.create(scope, await input(req)));
      return method(res, 'GET, POST');
    }
    const one = /^\/api\/multiplayer\/conversations\/([^/]+)$/.exec(path);
    if (one) {
      if (req.method !== 'GET') return method(res, 'GET');
      const after = new URL(req.url ?? path, 'http://localhost').searchParams.get('after');
      return json(res, 200, await service.conversation(scope, routeId(one[1]), after ?? undefined));
    }
    const action = /^\/api\/multiplayer\/conversations\/([^/]+)\/(messages|read|typing|bots)$/.exec(
      path,
    );
    if (action) {
      const id = routeId(action[1]);
      if (action[2] === 'bots' && req.method === 'GET')
        return json(res, 200, await service.candidates(scope, id));
      if (req.method !== 'POST') return method(res, action[2] === 'bots' ? 'GET, POST' : 'POST');
      const data = await input(req);
      if (action[2] === 'messages') {
        const after = new URL(req.url ?? path, 'http://localhost').searchParams.get('after');
        return json(res, 200, await service.message(scope, id, data, after ?? undefined));
      }
      if (action[2] === 'read') return json(res, 200, await service.read(scope, id, data));
      if (action[2] === 'typing') return json(res, 200, await service.typing(scope, id, data));
      return json(res, 200, await service.addBot(scope, id, data));
    }
    const remove = /^\/api\/multiplayer\/conversations\/([^/]+)\/bots\/([^/]+)\/remove$/.exec(path);
    if (remove) {
      if (req.method !== 'POST') return method(res, 'POST');
      await input(req);
      return json(res, 200, await service.removeBot(scope, routeId(remove[1]), routeId(remove[2])));
    }
    return json(res, 404, {
      error: 'Conversation endpoint not found.',
      code: 'multiplayer_unavailable',
    });
  } catch (error) {
    if (error instanceof MultiplayerError)
      return json(res, error.status, { error: error.message, code: error.code });
    // Database errors can include names, query values, or private message content.
    return json(res, 500, {
      error: 'Conversations are temporarily unavailable. Try again.',
      code: 'multiplayer_unavailable',
    });
  }
}
