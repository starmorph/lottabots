import type { MediaBlock, TranscriptMessage } from '../../shared/contracts/model.ts';
export function requireScreenshot(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('Desktop screenshot unavailable');
  return value;
}

export const image = (jpeg: string): MediaBlock => ({
  type: 'image',
  source: { type: 'base64', media_type: 'image/jpeg', data: jpeg },
});
export function trimImages(messages: TranscriptMessage[], keep = 3) {
  const copy = structuredClone(messages);
  let seen = 0;
  for (const message of [...copy.slice(1)].reverse()) {
    for (let index = message.content.length - 1; index >= 0; index--) {
      const block = message.content[index];
      if (block.type === 'image' && ++seen > keep) {
        message.content[index] = { type: 'text', text: '[Earlier screenshot omitted]' };
      }
      const content = block.type === 'tool_result' ? block.content : null;
      if (Array.isArray(content))
        for (let i = content.length - 1; i >= 0; i--)
          if (
            content[i].type === 'image' &&
            !(block.type === 'tool_result' && block.preserveImage) &&
            ++seen > keep
          )
            content[i] = { type: 'text', text: '[Earlier screenshot omitted]' };
    }
  }
  return copy;
}
