import type { IncomingMessage, ServerResponse } from 'node:http';
import type { OperatorSession } from '../runtime-types.ts';
import type { NotificationService } from '../notifications/service.ts';
import { json } from './primitives.ts';

export async function notificationRoutes(
  service: NotificationService,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  session: OperatorSession,
  read: (req: IncomingMessage, limit?: number) => Promise<Record<string, unknown>>,
) {
  if (path === '/api/notifications/config' && req.method === 'GET') {
    json(res, 200, service.configuration());
    return true;
  }
  const match = /^\/api\/notifications\/installations\/([^/]+)(\/presence)?$/.exec(path);
  if (!match) return false;
  const id = match[1];
  if (match[2] && req.method === 'PUT') {
    const body = await read(req, 16384);
    if (
      Object.keys(body).some((k) => !['active', 'botId', 'sourceId'].includes(k)) ||
      typeof body.active !== 'boolean' ||
      (body.sourceId !== undefined && typeof body.sourceId !== 'string') ||
      !(
        body.botId === null ||
        (typeof body.botId === 'string' && body.botId.length > 0 && body.botId.length <= 120)
      )
    )
      throw new Error('Invalid notification presence');
    await service.presence(id, session, body.active, body.botId, body.sourceId);
    json(res, 200, { ok: true });
    return true;
  }
  if (match[2]) return false;
  if (req.method === 'GET') {
    const value = await service.get(id, session);
    json(res, value ? 200 : 404, value || { error: 'Installation not found' });
    return true;
  }
  if (req.method === 'PUT') {
    json(res, 200, await service.register(id, await read(req, 16384), session));
    return true;
  }
  if (req.method === 'DELETE') {
    await service.remove(id, session);
    json(res, 200, { ok: true });
    return true;
  }
  return false;
}
