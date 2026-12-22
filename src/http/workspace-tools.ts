import { projectDrives, saveProjectDrive } from '../project-drives/service.ts';
import type { RenderFailureDelivery } from '../triggers/render-failure.ts';
import { workspaceOperation } from '../catalog/repository.ts';
import { recoveryHash } from '../recovery/service.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RouteContext } from './context.ts';
import { json, data, stringField } from './primitives.ts';
import {
  catalogList,
  catalogRead,
  parseTemplate,
  publishCatalog,
  importTemplate,
  previewSkillSync,
  syncSharedSkill,
  setCatalogPublished,
} from '../catalog/service.ts';
import { fields, identifier, revision } from '../catalog/validation.ts';
import { EventQueueFullError } from '../triggers/queue.ts';
import { renderFailureRoute } from '../triggers/render-failure.ts';
import { readTriggerCapability } from '../triggers/capability.ts';
import {
  readActionPolicy,
  saveActionPolicy,
  listActionRequests,
  decideAction,
} from '../approvals/service.ts';
import { connectionRequests, finishConnectionRequest } from '../connections/setup-requests.ts';
import {
  listTriggers,
  createTrigger,
  configureTrigger,
  receiveEvent,
} from '../triggers/service.ts';

type Context = Pick<
  RouteContext,
  'lab' | 'store' | 'config' | 'owned' | 'requestData' | 'connections'
>;
export async function webhookRoute(
  context: Context,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
) {
  const deliver = async (delivery: RenderFailureDelivery, token: string) => {
    if (context.config.executionEnabled === false) throw new Error('Execution disabled');
    return context.owned(() =>
      receiveEvent(
        context.lab,
        readTriggerCapability(token).triggerId,
        token,
        context.config.bridgeSecret,
        delivery.deliveryId,
        delivery.payload,
        context.config.tenantScope,
        delivery.authenticatedAt,
      ),
    );
  };
  if (await renderFailureRoute(req, res, path, context.config.renderFailureWebhook, deliver))
    return true;

  const match = /^(?:\/workspaces)?\/hooks\/([a-f0-9-]{36})$/.exec(path);
  if (!match) return false;
  if (req.method !== 'POST') return json(res, 405, { error: 'POST required' });
  if (context.config.executionEnabled === false)
    return json(res, 503, { error: 'Execution disabled' });
  try {
    if (req.headers['content-type']?.split(';')[0] !== 'application/json')
      throw new Error('JSON required');
    const payload = await data(req, 16000);
    const result = await context.owned(() =>
      receiveEvent(
        context.lab,
        match[1],
        req.headers.authorization?.replace(/^Bearer /, '') ?? '',
        context.config.bridgeSecret,
        req.headers['x-delivery-id'],
        payload,
        context.config.tenantScope,
      ),
    );
    return json(res, 200, result);
  } catch (error) {
    if (error instanceof EventQueueFullError) {
      res.setHeader('Retry-After', '60');
      return json(res, 503, { error: 'Event queue is full; retry delivery later.' });
    }
    return json(res, 400, {
      error:
        'Webhook delivery rejected; check authorization, event type, timestamp, delivery ID and routine status.',
    });
  }
}

export async function workspaceRoutes(
  context: Context,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
) {
  const { lab, store, owned, requestData, config, connections } = context;
  if (path === '/api/project-drives') {
    if (req.method === 'GET') return json(res, 200, await owned(() => projectDrives(store)));
    if (req.method === 'POST') {
      const { requestId, ...input } = await requestData(req, 16000);
      return json(
        res,
        200,
        await owned(() => saveProjectDrive(store, input, stringField(requestId, 'Request ID'))),
      );
    }
  }
  if (path === '/api/workspace-library' && req.method === 'GET')
    return json(res, 200, { items: await owned(() => catalogList(store)) });
  if (path === '/api/workspace-library/preview-import' && req.method === 'POST') {
    const input = fields(await requestData(req, 2_100_000), ['package']);
    return json(res, 200, parseTemplate(input.package));
  }
  const createEvent = /^\/api\/bots\/([a-z0-9-]+)\/create-event-routine$/.exec(path);
  if (createEvent && req.method === 'POST') {
    const { requestId, ...input } = fields(await requestData(req, 20000), [
      'requestId',
      'name',
      'prompt',
      'eventType',
      'maxPerHour',
    ]);
    const key = `event:${recoveryHash(stringField(requestId, 'Request ID'))}`;
    return json(
      res,
      201,
      await owned(() =>
        workspaceOperation(
          store,
          key,
          { botId: createEvent[1], input },
          createEvent[1],
          async () => {
            const { routine } = await lab.routines.operate(
              createEvent[1],
              'create',
              {
                name: input.name,
                prompt: input.prompt,
                trigger: 'webhook',
                timeZone: 'Europe/Paris',
                enabled: false,
              },
              { requestId: key },
            );
            return createTrigger(
              lab,
              {
                botId: createEvent[1],
                routineId: routine.id,
                eventType: input.eventType,
                maxPerHour: input.maxPerHour,
              },
              `${key}:trigger`,
            );
          },
        ),
      ),
    );
  }
  const item = /^\/api\/workspace-library\/([a-zA-Z0-9_-]+)\/(\d+)$/.exec(path);
  if (item && req.method === 'GET')
    return json(
      res,
      200,
      await owned(() => catalogRead(store, identifier(item[1]), revision(Number(item[2])))),
    );
  const library =
    /^\/api\/workspace-library\/(publish-template|publish-skill|import|preview-skill|sync-skill|publish)$/.exec(
      path,
    );
  if (library && req.method === 'POST') {
    const { requestId, ...input } = await requestData(req, 2_100_000);
    const id = `user:${stringField(requestId, 'Request ID')}`;
    return json(
      res,
      200,
      await owned(async () => {
        switch (library[1]) {
          case 'publish-template':
            return publishCatalog(lab, 'template', input, id);
          case 'publish-skill':
            return publishCatalog(lab, 'skill', input, id);
          case 'import':
            return importTemplate(lab, input, id);
          case 'preview-skill':
            return previewSkillSync(lab, input);
          case 'sync-skill':
            return syncSharedSkill(lab, input, id);
          default:
            return setCatalogPublished(store, input, id);
        }
      }),
    );
  }
  const bot = /^\/api\/bots\/([a-z0-9-]+)\/workspace-tools$/.exec(path);
  if (bot && req.method === 'GET')
    return json(
      res,
      200,
      await owned(async () => ({
        policy: await readActionPolicy(store, bot[1]),
        approvals: await listActionRequests(store, bot[1]),
        connections: await connectionRequests(store, bot[1]),
        triggers: await listTriggers(store, bot[1]),
        eventRoutines: (await lab.routines.list(bot[1])).routines
          .filter((routine) => routine.trigger === 'webhook')
          .map(({ id, name, enabled }) => ({ id, name, enabled })),
      })),
    );
  const action =
    /^\/api\/bots\/([a-z0-9-]+)\/(action-policy|action-requests|connection-requests|event-triggers)(?:\/([a-f0-9-]{36}))?$/.exec(
      path,
    );
  if (action && req.method === 'POST') {
    const [, botId, kind, id] = action;
    const input = await requestData(req, 20000);
    return json(
      res,
      200,
      await owned(async () => {
        if (kind === 'action-policy' && !id) return saveActionPolicy(store, botId, input);
        if (kind === 'action-requests' && id) return decideAction(store, botId, id, input);
        if (kind === 'connection-requests' && id) {
          fields(input, ['decision']);
          return finishConnectionRequest(
            store,
            connections,
            botId,
            id,
            input.decision,
            config.tenantScope,
          );
        }
        if (kind === 'event-triggers' && id)
          return configureTrigger(lab, botId, id, input, config.bridgeSecret, config.tenantScope);
        if (kind === 'event-triggers' && !id) {
          const { requestId, ...args } = input;
          return createTrigger(
            lab,
            { ...args, botId },
            `user:${stringField(requestId, 'Request ID')}`,
          );
        }
        throw new Error('Unsupported workspace action');
      }),
    );
  }
  return false;
}
