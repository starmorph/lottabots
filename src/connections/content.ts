import { record } from '../../shared/contracts/validation.ts';
import { mediaBlocks } from '../media.ts';
import { ConnectionError } from './http.ts';

// Preserve the connector's existing 1 MB result limit. Normalize images before
// they reach a receipt or either model adapter; never fetch resource/image URLs.
export async function connectorImages(content: unknown[]) {
  const images = content.map(record).filter((block) => block.type === 'image');
  if (images.length > 4)
    throw new ConnectionError('invalid_result', 'The connector returned too many images.');
  const result = [];
  let bytes = 0;
  for (const image of images) {
    if (
      typeof image.mimeType !== 'string' ||
      !['image/png', 'image/jpeg'].includes(image.mimeType) ||
      typeof image.data !== 'string' ||
      !image.data ||
      image.data.length > 1_000_000 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.data)
    )
      throw new ConnectionError('invalid_result', 'The connector returned an unsupported image.');
    const decoded = Buffer.from(image.data, 'base64');
    bytes += decoded.length;
    if (bytes > 750_000)
      throw new ConnectionError('invalid_result', 'Connector images exceed the result size limit.');
    try {
      result.push(
        ...(await mediaBlocks({ name: 'Connector image', mime: image.mimeType, content: decoded })),
      );
    } catch {
      throw new ConnectionError('invalid_result', 'The connector returned an invalid image.');
    }
    if (result.some((block) => block.type !== 'image') || JSON.stringify(result).length > 1_000_000)
      throw new ConnectionError(
        'invalid_result',
        'Normalized connector images exceed the result size limit.',
      );
  }
  return result;
}
