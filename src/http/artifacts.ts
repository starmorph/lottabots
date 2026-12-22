import type { IncomingMessage, ServerResponse } from 'node:http';
import { validateUploadMedia } from '../media.ts';
import type { RouteContext } from './context.ts';
import { end, json, optionalString, stringField } from './primitives.ts';

export async function artifactsRoutes(
  context: Pick<RouteContext, 'store' | 'owned' | 'requestData'>,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  const { store, owned, requestData } = context;
  if (path === '/api/artifacts' && req.method === 'POST') {
    const input = await requestData(req);
    let content = input.content;
    if (input.base64 !== undefined) {
      if (
        typeof input.base64 !== 'string' ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.base64)
      )
        throw new Error('Invalid file encoding');
      content = Buffer.from(input.base64, 'base64');
    }
    const name = stringField(input.name, 'Name');
    const mime = await validateUploadMedia(
      name,
      optionalString(input.mime, 'MIME type') || 'application/octet-stream',
      content,
    );
    if (typeof content !== 'string' && !Buffer.isBuffer(content))
      throw new Error('Artifact content must be text or base64');
    const artifactContent = content;
    return json(
      res,
      201,
      await owned(() =>
        store.saveArtifact({
          name,
          content: artifactContent,
          mime,
          description: optionalString(input.description, 'Description'),
        }),
      ),
    );
  }
  const removal = /^\/api\/artifacts\/([a-f0-9-]{36})\/remove$/.exec(path);
  if (removal) {
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
    const { removedIds, objectKeys } = await owned(() => store.removeArtifact(removal[1]));
    // Delete private objects only after the rows commit. A failure leaves an
    // unreferenced object for operator cleanup and is not retried.
    const objects = store.artifactObjects;
    if (objects)
      for (const key of objectKeys)
        await objects.delete(key).catch(() => {
          console.error('Removed artifact object cleanup failed');
        });
    return json(res, 200, { removedIds });
  }
  const artifact = /^\/api\/artifacts\/([a-f0-9-]+)(\/file)?$/.exec(path);
  if (artifact && req.method === 'GET') {
    const a = await owned(() => store.artifact(artifact[1], true)),
      { content, ...meta } = a;
    if (artifact[2]) {
      res.setHeader('Content-Type', a.mime);
      res.setHeader('Content-Disposition', `attachment; filename="${a.name}"`);
      return end(res, content);
    }
    return json(res, 200, {
      ...meta,
      ...(a.mime.startsWith('text/') || a.mime === 'application/json'
        ? { text: content.toString('utf8').slice(0, 300000) }
        : {}),
    });
  }

  return false;
}
