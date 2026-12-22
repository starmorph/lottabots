import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RouteContext } from './context.ts';
import { detectedMime } from '../media.ts';
import { saveDriveArtifact } from '../project-drives/artifact.ts';
import { json } from './primitives.ts';
import { driveForBot, mountedSandbox, driveRequest } from '../project-drives/reader.ts';

function uploadPath(input: Record<string, unknown>) {
  if (
    typeof input.name !== 'string' ||
    !input.name.trim() ||
    input.name.length > 200 ||
    input.name.includes('/') ||
    input.name.includes('\\') ||
    Array.from(input.name).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
    input.name === '.' ||
    input.name === '..' ||
    input.name.startsWith('.render-bots-')
  )
    throw new Error('Choose a valid filename');
  const folder = input.folder === undefined ? 'uploads' : input.folder;
  if (
    typeof folder !== 'string' ||
    folder.split('/').some((part) => part.startsWith('.render-bots-'))
  )
    throw new Error('Choose a valid drive folder');
  return folder ? folder + '/' + input.name : input.name;
}

export async function driveFilesRoute(
  { lab, store, owned, requestData }: Pick<RouteContext, 'lab' | 'store' | 'owned' | 'requestData'>,
  req: IncomingMessage,
  res: ServerResponse,
  botId: string,
) {
  const target = () =>
    owned(async () => {
      const drive = await driveForBot(store, botId);
      if (!drive) return null;
      // The operator can browse through another member's mount while this bot sleeps.
      const own = mountedSandbox(botId, drive.id, lab.desktop(botId));
      if (own) return { ...drive, sandbox: own };
      for (const session of lab.sessions.values()) {
        const sandbox = mountedSandbox(session.botId, drive.id, session);
        if (sandbox && (await driveForBot(store, session.botId))?.id === drive.id)
          return { ...drive, sandbox };
      }
      return { ...drive, sandbox: null };
    });
  const drive = await target();
  if (req.method === 'GET')
    return json(res, 200, drive && { id: drive.id, label: drive.label, ready: !!drive.sandbox });
  if (!drive) throw new Error('This bot has no assigned drive');
  const input = await requestData(req, 5500000);
  if (input.driveId !== drive.id)
    throw new Error('Drive assignment changed. Refresh the inspector.');
  if (input.mode === 'open')
    return json(
      res,
      200,
      drive.sandbox ? { status: 'ready' } : await lab.prewarmBot(botId, 'drive'),
    );
  if (!drive.sandbox) throw new Error('The drive needs a running sandbox from an assigned bot');
  if (
    input.mode !== 'snapshot' &&
    input.mode !== 'image' &&
    input.mode !== 'upload' &&
    input.mode !== 'read' &&
    input.mode !== 'list' &&
    input.mode !== 'find'
  )
    throw new Error('Unknown drive operation');
  const verify = async () => {
    const current = await target();
    if (current?.id !== drive.id || current.sandbox !== drive.sandbox)
      throw new Error('Drive access changed. Refresh the inspector.');
  };
  const request =
    input.mode === 'upload'
      ? driveRequest('upload', {
          path: uploadPath(input),
          base64: input.base64,
        })
      : driveRequest(
          input.mode === 'snapshot' || input.mode === 'image' ? 'attachment' : input.mode,
          input,
        );
  const page = await lab.driveRequests.run(lab.deps.dispatch, drive.sandbox, request, verify);
  await verify();
  if (input.mode === 'image') {
    if (!('base64' in page)) throw new Error('Missing image');
    const bytes = Buffer.from(page.base64, 'base64');
    const mime = detectedMime(bytes);
    if (mime !== 'image/png' && mime !== 'image/jpeg')
      throw new Error('No image preview for this file');
    return json(res, 200, { base64: page.base64, mime });
  }
  if (request.mode === 'upload') {
    const bytes = Buffer.from(request.base64, 'base64');
    if (
      !('sha256' in page) ||
      page.sha256 !== createHash('sha256').update(bytes).digest('hex') ||
      page.bytes !== bytes.length
    )
      throw new Error('Upload could not be confirmed. Check the drive before trying again.');
    if (input.attach !== true) return json(res, 201, { path: request.path });
  }
  if (input.mode === 'snapshot' || request.mode === 'upload') {
    const artifact = await owned(async () => {
      await verify();
      return saveDriveArtifact(
        store,
        request.path,
        request.mode === 'upload' ? { base64: request.base64 } : page,
      );
    });
    return json(res, 201, artifact);
  }
  return json(res, 200, page);
}
