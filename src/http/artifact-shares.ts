import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ArtifactSharing, SharedArtifact } from '../artifact-sharing/sharing.ts';
import { artifactHtmlPolicy, isHtmlArtifact } from '../../shared/artifact-html.ts';
import { artifactPage } from '../artifact-sharing/page.ts';
import type { RouteContext } from './context.ts';
import { json, stringField } from './primitives.ts';

export async function artifactShareRoutes(
  context: Pick<RouteContext, 'owned' | 'requestData'>,
  sharing: ArtifactSharing,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  const match = /^\/api\/artifacts\/([a-f0-9-]{36})\/share(\/(?:publish|revoke))?$/.exec(path);
  if (!match) return false;
  if (match[2]) {
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
    if (match[2] === '/revoke')
      return json(res, 200, await context.owned(() => sharing.revoke(match[1])));
    const input = await context.requestData(req);
    return json(
      res,
      200,
      await context.owned(() =>
        sharing.publish(
          match[1],
          stringField(input.expectedPublishedArtifactId, 'Published artifact ID'),
        ),
      ),
    );
  }
  if (req.method === 'GET')
    return json(res, 200, await context.owned(() => sharing.state(match[1])));
  if (req.method === 'POST')
    return json(res, 200, await context.owned(() => sharing.create(match[1])));
  if (req.method === 'DELETE')
    return json(res, 200, await context.owned(() => sharing.revoke(match[1])));
  return json(res, 405, { error: 'Method not allowed' });
}

/** No operator session, workspace initialization, model calls, or sandbox allocation. */
export async function publicArtifactRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  read: (token: string) => Promise<SharedArtifact>,
): Promise<boolean> {
  if (!path.startsWith('/share/')) return false;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  const match = /^\/share\/([A-Za-z0-9_-]{80,1024})(\/(?:file|preview))?$/.exec(path);
  if (!match || !['GET', 'HEAD'].includes(req.method || ''))
    return json(res, 404, { error: 'Shared file unavailable' });
  let artifact: SharedArtifact;
  try {
    artifact = await read(match[1]);
  } catch {
    return json(res, 404, { error: 'Shared file unavailable' });
  }
  if (match[2]) {
    const inline = match[2] === '/preview';
    const html = inline && isHtmlArtifact(artifact);
    if (inline && !html && !['image/jpeg', 'image/png'].includes(artifact.mime))
      return json(res, 404, { error: 'Preview unavailable' });
    res.setHeader(
      'Content-Security-Policy',
      html
        ? `${artifactHtmlPolicy}; sandbox allow-scripts; frame-ancestors 'self'`
        : "default-src 'none'; sandbox; frame-ancestors 'none'",
    );
    res.setHeader('Content-Type', html ? 'text/html; charset=utf-8' : artifact.mime);
    res.setHeader(
      'Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename="${artifact.name}"`,
    );
    res.setHeader('Content-Length', artifact.content.length);
    res.end(req.method === 'HEAD' ? undefined : artifact.content);
  } else {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(req.method === 'HEAD' ? undefined : artifactPage(artifact, `/share/${match[1]}`));
  }
  return true;
}
