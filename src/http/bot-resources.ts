import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RouteContext } from './context.ts';
import { booleanField, json, stringField } from './primitives.ts';
import { SKILL_UPLOAD_REQUEST_BYTES } from '../../shared/contracts/skill-upload.ts';
import { uploadSkill } from '../skills/upload.ts';
import { driveFilesRoute } from './drive-files.ts';

export async function botResourceRoutes(
  context: Pick<RouteContext, 'lab' | 'store' | 'owned' | 'requestData'>,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  const { lab, store, owned, requestData } = context;
  const drive = /^\/api\/bots\/([a-z0-9-]+)\/drive-files$/.exec(path);
  if (drive && (req.method === 'GET' || req.method === 'POST'))
    return driveFilesRoute(context, req, res, drive[1]);
  const noteRoute = /^\/api\/bots\/([a-z0-9-]+)\/notes(?:\/([a-f0-9-]+)\/(update|delete))?$/.exec(
    path,
  );
  if (noteRoute) {
    const [, botId, id, operation] = noteRoute;
    if (req.method === 'GET' && !id)
      return json(res, 200, await owned(() => lab.notes.list(botId)));
    if (req.method === 'POST') {
      const input = await requestData(req, 20000);
      if (
        typeof input.requestId !== 'string' ||
        !input.requestId.trim() ||
        input.requestId.length > 150
      )
        throw new Error('A stable note request ID is required');
      const { requestId, ...fields } = input;
      return json(
        res,
        200,
        await owned(() =>
          lab.notes.operate(
            botId,
            operation || 'create',
            { ...fields, ...(id ? { id } : {}) },
            { requestId: `user:${requestId}` },
          ),
        ),
      );
    }
  }
  const reminderRoute = /^\/api\/bots\/([a-z0-9-]+)\/reminders(?:\/([a-f0-9-]+)\/(cancel))?$/.exec(
    path,
  );
  if (reminderRoute) {
    const [, botId, id, operation] = reminderRoute;
    if (req.method === 'GET' && !id)
      return json(res, 200, await owned(() => lab.reminders.list(botId)));
    if (req.method === 'POST' && operation === 'cancel') {
      const input = await requestData(req, 1000);
      if (
        Object.keys(input).some((key) => !['version', 'requestId'].includes(key)) ||
        typeof input.requestId !== 'string' ||
        !input.requestId.trim() ||
        input.requestId.length > 100
      )
        throw new Error('A stable reminder request ID and version are required');
      return json(
        res,
        200,
        await owned(() =>
          lab.reminders.operate(
            botId,
            'cancel',
            { id, version: input.version },
            { requestId: `user:${String(input.requestId)}` },
          ),
        ),
      );
    }
  }
  const routineRoute =
    /^\/api\/bots\/([a-z0-9-]+)\/routines(?:\/(preview|[a-f0-9-]+)(?:\/(pause|resume|run|delete))?)?$/.exec(
      path,
    );
  if (routineRoute) {
    const [, botId, id, operation] = routineRoute;
    if (req.method === 'GET' && !id)
      return json(res, 200, await owned(() => lab.routines.list(botId)));
    if (req.method === 'POST') {
      const input = await requestData(req, 16000);
      if (!id) {
        const { requestId, ...fields } = input;
        return json(
          res,
          201,
          await owned(() =>
            lab.routines.operate(botId, 'create', fields, {
              requestId: `user:${stringField(requestId, 'Request ID')}`,
            }),
          ),
        );
      }
      if (id === 'preview')
        return json(
          res,
          200,
          await owned(async () => {
            await store.bot(botId);
            return lab.routines.preview(input);
          }),
        );
      if (operation) {
        if (
          typeof input.requestId !== 'string' ||
          !input.requestId.trim() ||
          input.requestId.length > 100
        )
          throw new Error('A stable routine request ID is required');
        return json(
          res,
          200,
          await owned(() =>
            lab.routines.operate(
              botId,
              operation,
              { id },
              { requestId: `user:${String(input.requestId)}` },
            ),
          ),
        );
      }
    }
  }
  const skillUpload = /^\/api\/bots\/([a-z0-9-]+)\/skills\/upload$/.exec(path);
  if (skillUpload && req.method === 'POST') {
    const { requestId, ...input } = await requestData(req, SKILL_UPLOAD_REQUEST_BYTES);
    const id = `user:${stringField(requestId, 'Request ID')}`;
    return json(res, 200, await owned(() => uploadSkill(lab, skillUpload[1], input, id)));
  }
  const reactionRoute = /^\/api\/bots\/([a-z0-9-]+)\/messages\/([a-zA-Z0-9-]+)\/reactions$/.exec(
    path,
  );
  if (reactionRoute && req.method === 'POST') {
    const input = await requestData(req, 1000);
    return json(
      res,
      200,
      await owned(() =>
        store.setReaction(
          reactionRoute[1],
          reactionRoute[2],
          stringField(input.emoji, 'Emoji'),
          booleanField(input.active, 'Active'),
        ),
      ),
    );
  }

  return false;
}
