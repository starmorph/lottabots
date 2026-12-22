import type { Store } from '../store.ts';
import { isRecord } from '../../shared/contracts/validation.ts';

import { validateUploadMedia } from '../media.ts';
import { driveBase64 } from './reader.ts';

export async function saveDriveArtifact(
  store: Store,
  path: string,
  value: unknown,
  owner?: { botId: string; taskId: string; replacesArtifactId?: string },
) {
  if (!isRecord(value)) throw new Error('Missing drive attachment');
  let content: Buffer;
  if ('base64' in value) content = Buffer.from(driveBase64(value.base64), 'base64');
  else if (
    typeof value.content === 'string' &&
    value.nextOffset === null &&
    value.content &&
    Buffer.byteLength(value.content) <= 300000
  )
    content = Buffer.from(value.content);
  else throw new Error('Incomplete drive attachment');
  const filename = path.split('/').at(-1) || 'file';
  const name = filename
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[^a-zA-Z0-9]/, 'f_')
    .slice(0, 120);
  const mime = await validateUploadMedia(
    name,
    /\.(md|markdown)$/i.test(name)
      ? 'text/markdown'
      : /\.csv$/i.test(name)
        ? 'text/csv'
        : 'application/octet-stream',
    content,
  );
  return store.saveArtifact({
    ...owner,
    name,
    mime,
    content,
    description: 'Snapshot of ' + path,
  });
}
