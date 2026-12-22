import type { ContentBlock, TranscriptMessage } from '../shared/contracts/model.ts';
import sharp from 'sharp';
import { pdfPages } from './media/pdf.ts';
import { record } from '../shared/contracts/validation.ts';

export const MEDIA_BUDGET = 12_000_000;
export function detectedMime(bytes: Buffer, fallback = 'application/octet-stream', name = '') {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (bytes.subarray(0, 2).toString() === 'PK') {
    const office: Record<string, string> = {
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    };
    if (office[name.split('.').at(-1)?.toLowerCase() || ''])
      return office[name.split('.').at(-1)!.toLowerCase()];
  }
  if (
    (!fallback || fallback === 'application/octet-stream') &&
    /\.(txt|md|csv|tsv|json|jsonl|yaml|yml|toml|ini|js|jsx|ts|tsx|py|rb|go|rs|java|c|cpp|h|sh|sql|html|css|log|xml|svg)$/i.test(
      name,
    )
  ) {
    try {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (!decoded.includes('\0')) return /\.json$/i.test(name) ? 'application/json' : 'text/plain';
    } catch {
      /* Keep binary metadata. */
    }
  }
  return fallback;
}
export async function mediaBlocks(artifact: {
  content: Buffer;
  name: string;
  mime: string;
}): Promise<ContentBlock[]> {
  const { content: bytes, name } = artifact,
    mime = detectedMime(bytes, artifact.mime, name);
  if (mime === 'image/png' || mime === 'image/jpeg') {
    if (detectedMime(bytes) !== mime) throw new Error(`${name}: invalid ${mime} signature`);
    try {
      const input = sharp(bytes, { limitInputPixels: 32_000_000, failOn: 'warning' });
      const meta = await input.metadata();
      if (!meta.width || !meta.height || (meta.pages ?? 1) > 1)
        throw new Error('Unsupported image');
      // Fully decode and normalize, strip metadata, and bound model pixels/bytes.
      const data = await input
        .rotate()
        .resize({ width: 1568, height: 1568, fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer();
      if (data.length > 4_000_000) throw new Error('Image is too large after decoding');
      return [
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: data.toString('base64') },
        },
      ];
    } catch {
      throw new Error(
        `${name}: cannot decode this image; upload a valid JPEG or PNG up to 32 megapixels`,
      );
    }
  }
  if (mime === 'application/pdf') {
    if (detectedMime(bytes) !== mime) throw new Error(`${name}: invalid PDF signature`);
    try {
      await pdfPages(bytes);
      return [
        {
          type: 'document',
          title: name,
          source: { type: 'base64', media_type: 'application/pdf', data: bytes.toString('base64') },
        },
      ];
    } catch {
      throw new Error(`${name}: upload a readable, unencrypted PDF with 1–100 pages`);
    }
  }
  if (mime.startsWith('text/') || mime === 'application/json') {
    const text = bytes.toString('utf8');
    return [
      {
        type: 'text',
        text: `${name}\n${text.slice(0, 60000)}${text.length > 60000 ? '\n[Truncated at 60,000 characters]' : ''}`,
      },
    ];
  }
  return [
    {
      type: 'text',
      text: `${name}: stored as ${mime}. Direct understanding of this file type is not supported. For Word, Excel or PowerPoint files, use read_document when enabled to extract text/cells; otherwise upload a PDF/text export or use an installed conversion skill in the bot sandbox. Do not claim to have read its contents.`,
    },
  ];
}
export async function validateUploadMedia(name: string, mime: string, content: unknown) {
  if (!Buffer.isBuffer(content)) return mime;
  const detected = detectedMime(content, mime, name);
  if (['image/jpeg', 'image/png', 'application/pdf'].includes(detected))
    await mediaBlocks({ name, mime: detected, content });
  return detected;
}

export async function assertModelMediaBudget(messages: TranscriptMessage[]) {
  let bytes = 0,
    pages = 0;
  async function visit(blocks: ContentBlock[]): Promise<void> {
    for (const block of blocks) {
      if (block.type === 'tool_result' && Array.isArray(block.content)) await visit(block.content);
      if (
        (block.type === 'image' || block.type === 'document') &&
        block.source?.type === 'base64'
      ) {
        bytes += Buffer.byteLength(block.source.data);
        if (bytes > MEDIA_BUDGET)
          throw new Error(
            'Media exceeds the 12 MB model-input budget. Send fewer or smaller files.',
          );
        if (block.type === 'document')
          pages += await pdfPages(Buffer.from(block.source.data, 'base64'));
        if (pages > 100)
          throw new Error(
            'PDF attachments exceed the 100-page total per request. Send fewer pages.',
          );
      }
    }
  }
  for (const message of messages) {
    await visit(message.content);
    for (const replay of message.modelMessages ?? []) {
      if (Array.isArray(replay.content))
        for (const part of replay.content) {
          if (part.type === 'text') continue;
          if ((part.type !== 'image' && part.type !== 'document') || part.source.type !== 'data')
            throw new Error(
              'Provider replay must use supported inline media, not URLs or provider files',
            );
          await visit([
            {
              type: part.type,
              source: {
                type: 'base64',
                media_type: part.source.mimeType,
                data: part.source.value,
              },
            },
          ]);
        }
      const geminiParts: unknown = replay.metadata?.geminiParts;
      if (Array.isArray(geminiParts))
        for (const raw of geminiParts) {
          const part = record(raw);
          if (part.fileData !== undefined) throw new Error('Provider file replay is unavailable');
          if (part.inlineData !== undefined) {
            const media = record(part.inlineData);
            if (
              typeof media.data !== 'string' ||
              !['image/png', 'image/jpeg', 'application/pdf'].includes(String(media.mimeType))
            )
              throw new Error('Unsupported provider replay media');
            await visit([
              {
                type: media.mimeType === 'application/pdf' ? 'document' : 'image',
                source: { type: 'base64', media_type: String(media.mimeType), data: media.data },
              },
            ]);
          }
        }
    }
  }
}
