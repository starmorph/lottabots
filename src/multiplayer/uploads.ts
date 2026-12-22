import { record } from '../../shared/contracts/validation.ts';
import { boundedText, identifierValue, MultiplayerError } from './policy.ts';

export function parseUpload(value: unknown) {
  const input = record(value),
    requestId = identifierValue(input.requestId),
    name = boundedText(input.name, 'Filename', 120),
    mime = boundedText(input.mime, 'File type', 150),
    base64 = boundedText(input.base64, 'File', 5_400_000);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) throw new MultiplayerError('Invalid file encoding.');
  const content = Buffer.from(base64, 'base64');
  if (content.toString('base64') !== base64 || content.length < 1 || content.length > 4_000_000)
    throw new MultiplayerError('Files must be between 1 byte and 4 MB.');
  return { requestId, name, mime, base64, content };
}
