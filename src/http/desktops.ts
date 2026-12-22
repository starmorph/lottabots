import type { IncomingMessage, ServerResponse } from 'node:http';
import type { OperatorSession } from '../runtime-types.ts';
import type { RouteContext } from './context.ts';
import { end, json } from './primitives.ts';

export async function desktopsRoutes(
  context: Pick<
    RouteContext,
    'lab' | 'store' | 'config' | 'deps' | 'owned' | 'requestData' | 'desktopRelay'
  >,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  operatorSession: OperatorSession,
): Promise<boolean> {
  const { lab, store, config, deps, owned, requestData, desktopRelay } = context;
  const prewarm = /^\/api\/bots\/([a-z0-9-]+)\/prewarm$/.exec(path);
  if (prewarm && req.method === 'POST') {
    await owned(() => store.bot(prewarm[1]));
    const input = await requestData(req, 1000);
    if (Object.keys(input).length) throw new Error('Prewarm does not accept task or desktop input');
    return json(res, 200, await lab.prewarmBot(prewarm[1]));
  }
  const desktop = /^\/api\/desktops\/([a-f0-9-]+)\/(frame|action|capture|connect)$/.exec(path);
  if (desktop) {
    if (config.executionEnabled === false)
      return json(res, 503, {
        error: 'Computer access is disabled until provider setup is complete',
        code: 'execution_disabled',
      });
    const s = await owned(() => lab.session(desktop[1]));
    if (desktop[2] === 'connect' && req.method === 'POST') {
      const input = await requestData(req);
      return json(
        res,
        200,
        await owned(() => desktopRelay!.issue(s, operatorSession, input.epoch)),
      );
    }
    if (desktop[2] === 'frame' && req.method === 'GET') {
      if (!s.frame) return json(res, 404, { error: 'Waiting for desktop' });
      res.setHeader('Content-Type', 'image/jpeg');
      return end(res, s.frame);
    }
    if (desktop[2] === 'action' && req.method === 'POST') {
      const input = await requestData(req);
      if (input.epoch !== s.epoch) throw new Error('Desktop control changed');
      const { pending } = await owned(() => ({ pending: s.command(input.action, 'human') }));
      const result = await pending;
      await deps.assertMembership?.();
      return json(res, 200, result);
    }
    if (desktop[2] === 'capture' && req.method === 'POST') {
      if (!s.frame || Date.now() - s.frameAt > 10000)
        throw new Error('No fresh screenshot available');
      const a = await owned(async () => {
        const saved = await store.saveArtifact({
          name: `${s.botId}-${Date.now()}.jpg`,
          content: s.frame!,
          mime: 'image/jpeg',
          botId: s.botId,
        });
        await store.chat(s.botId, 'artifact', `Saved ${saved.name}`, {
          artifactIds: [saved.id],
        });
        return saved;
      });
      return json(res, 201, a);
    }
  }

  return false;
}
