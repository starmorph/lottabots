/** An authored presentation boundary, never a character-count or heading heuristic. */
export const REPLY_BREAK = '<!-- reply-break -->';
export const MAX_REPLY_PARTS = 12;

function edgeNewlines(text: string): string {
  return text.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, '');
}

/** Keep Markdown blocks intact. A marker must occupy its own unindented line. */
export function splitReplyParts(text: string, { streaming = false } = {}): string[] {
  const parts: string[] = [];
  let current = '';
  let mergedBoundary = false;
  let fence: { character: string; length: number } | undefined;
  const lines = text.match(/[^\n]*(?:\n|$)/g) ?? [];
  for (const line of lines) {
    if (!line) continue;
    const body = line.replace(/\r?\n$/, '');
    if (mergedBoundary && !body.trim()) continue;
    mergedBoundary = false;
    const fenced = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(body);
    if (fence) {
      current += line;
      if (
        fenced &&
        fenced[1][0] === fence.character &&
        fenced[1].length >= fence.length &&
        /^\s*$/.test(fenced[2])
      )
        fence = undefined;
      continue;
    }
    if (fenced && !(fenced[1][0] === '`' && fenced[2].includes('`'))) {
      fence = { character: fenced[1][0], length: fenced[1].length };
      current += line;
      continue;
    }
    // Never flash a partial protocol token while a model delta ends mid-line.
    const trimmedEnd = body.trimEnd();
    if (streaming && !line.endsWith('\n') && trimmedEnd && REPLY_BREAK.startsWith(trimmedEnd))
      continue;
    if (trimmedEnd === REPLY_BREAK) {
      if (current.trim()) {
        if (parts.length < MAX_REPLY_PARTS - 1) {
          parts.push(edgeNewlines(current));
          current = '';
        } else {
          current = edgeNewlines(current) + '\n\n';
          mergedBoundary = true;
        }
      } else current = '';
      continue;
    }
    current += line;
  }
  if (current.trim()) parts.push(edgeNewlines(current));
  return parts;
}

/** Part zero preserves the message identity used before grouped replies existed. */
export function replyPartId(baseId: string, index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= MAX_REPLY_PARTS)
    throw new Error('Invalid reply part index');
  return index === 0 ? baseId : `${baseId}-part-${index}`;
}

export function joinedReplyText(text: string): string {
  return splitReplyParts(text).join('\n\n');
}
