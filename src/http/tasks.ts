import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RouteContext } from './context.ts';
import { json, optionalString, stringArray, stringField } from './primitives.ts';

export async function tasksRoutes(
  context: Pick<RouteContext, 'lab' | 'store' | 'config' | 'owned' | 'requestData'>,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  const { lab, store, config, owned, requestData } = context;
  const savedResultRoute = /^\/api\/tasks\/([a-f0-9-]{36})\/results\/([a-f0-9-]{36})$/.exec(path);
  if (savedResultRoute && req.method === 'GET') {
    const result = await owned(() =>
      lab.savedSkillResult(savedResultRoute[1], savedResultRoute[2]),
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="command-result-${savedResultRoute[2]}.json"`,
    );
    return json(res, 200, result);
  }
  const botRoute =
    /^\/api\/bots\/([a-z0-9-]+)\/(start|stop|recover-sandbox|control|resume|tasks|settings|sidebar|delete|handoff)$/.exec(
      path,
    );
  if (botRoute && req.method === 'POST') {
    const [, botId, op] = botRoute;
    if (op !== 'delete') await owned(() => store.bot(botId));
    const input = await requestData(req);
    if (op === 'start') return json(res, 200, (await lab.start(botId)).public());
    if (op === 'recover-sandbox') {
      lab.assertExecution();
      const s = lab.session(stringField(input.sessionId, 'Sandbox session'));
      if (s.botId !== botId) throw new Error('Sandbox belongs to another bot');
      await lab.stop(s, false, stringField(input.taskId, 'Interrupted task'));
      if (!s.cleanupConfirmed || s.status !== 'stopped')
        throw new Error('Sandbox cleanup is unconfirmed. Check its status before trying again.');
      return json(res, 200, { ok: true });
    }
    if (op === 'stop') {
      const s = lab.desktop(botId);
      if (s) await lab.stop(s);
      return json(res, 200, { ok: true });
    }
    if (op === 'control') {
      await owned(() => lab.pause(botId));
      return json(res, 200, { ok: true, desktop: lab.desktop(botId)?.public() });
    }
    if (op === 'resume') {
      await lab.resume(botId);
      return json(res, 200, { ok: true });
    }
    if (op === 'tasks')
      return json(
        res,
        202,
        await lab.submit(botId, stringField(input.prompt, 'Prompt'), {
          artifactIds: stringArray(input.artifactIds),
          requestId: optionalString(input.requestId, 'Request ID'),
          replyToId: input.replyToId === null ? null : optionalString(input.replyToId, 'Reply ID'),
        }),
      );
    if (op === 'settings') return json(res, 200, await lab.updateBotProfile(botId, input));
    if (op === 'sidebar')
      return json(res, 200, await owned(() => store.updateBotSidebar(botId, input)));
    if (op === 'delete') return json(res, 200, await lab.deleteBot(botId));
    if (op === 'handoff') {
      lab.assertExecution();
      const parent = await owned(() => store.task(stringField(input.parentId, 'Parent ID')));
      if (parent.botId !== botId) throw new Error('Select a task belonging to this bot');
      const task = await owned(async () =>
        store.createTask(stringField(input.botId, 'Bot ID'), stringField(input.prompt, 'Prompt'), {
          parentId: parent.id,
          artifactIds: stringArray(input.artifactIds),
          requestId: optionalString(input.requestId, 'Request ID'),
          ...(config.tenantScope ? { authorization: config.tenantScope } : {}),
        }),
      );
      return json(res, 202, task);
    }
  }
  const recoveryRoute = /^\/api\/tasks\/([a-f0-9-]+)\/resume$/.exec(path);
  if (recoveryRoute && req.method === 'POST') {
    lab.assertExecution();
    const input = await requestData(req);
    return json(
      res,
      200,
      await owned(() => lab.resumeTask(recoveryRoute[1], { revision: input.revision })),
    );
  }
  const sendNowRoute = /^\/api\/tasks\/([a-f0-9-]+)\/send-now$/.exec(path);
  if (sendNowRoute && req.method === 'POST') {
    // Like a new message, the scheduler tick dispatches it once the stopped work drains.
    await owned(() => lab.sendNow(sendNowRoute[1]));
    return json(res, 200, { ok: true });
  }
  const taskRoute = /^\/api\/tasks\/([a-f0-9-]+)\/cancel$/.exec(path);
  if (taskRoute && req.method === 'POST') {
    await owned(async () => {
      const t = await store.task(taskRoute[1]);
      if (t.status === 'queued') {
        await store.saveTask({ ...t, status: 'cancelled', finishedAt: Date.now() });
        await store.chat(t.botId, 'system', 'Queued task cancelled.', { taskId: t.id });
      } else if (t.status === 'interrupted' && t.routine) {
        await store.saveTask({
          ...t,
          status: 'cancelled',
          finishedAt: Date.now(),
          cancelReason:
            'Interrupted routine task explicitly cancelled by you. Earlier effects were not undone.',
        });
        await store.chat(
          t.botId,
          'system',
          'Interrupted routine task cancelled. Earlier effects may still exist; no work was replayed.',
          { taskId: t.id },
        );
      } else if (['running', 'dispatching'].includes(t.status))
        await lab.pause(
          t.botId,
          'Task cancelled by you. Already-delivered browser actions may have completed.',
        );
    });
    return json(res, 200, { ok: true });
  }

  return false;
}
