import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Authorization } from '../../shared/contracts/entities.ts';
import type { SlackPeoplePhotos } from '../slack/people-photos.ts';

export async function peoplePhotoRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  scope: Authorization,
  photos: Pick<SlackPeoplePhotos, 'photo' | 'selfUrl'>,
): Promise<boolean> {
  const match = /^\/api\/multiplayer\/people\/([^/]+)\/photo\/([a-f0-9]{64})$/.exec(path);
  const self = path === '/api/account/photo';
  if (!match && !self) return false;
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.writeHead(405);
    res.end();
    return true;
  }
  try {
    if (self) {
      const photoUrl = await photos.selfUrl(scope);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ photoUrl }));
      return true;
    }
    if (!match) return false;
    const userId = decodeURIComponent(match[1]);
    if (!userId || userId.length > 512 || userId.includes('\0')) throw new Error('Invalid person');
    const bytes = await photos.photo(scope, userId, match[2]);
    if (bytes) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': bytes.length });
      res.end(bytes);
      return true;
    }
  } catch {
    /* Images fail closed without exposing membership or provider details. */
  }
  res.writeHead(404);
  res.end();
  return true;
}
