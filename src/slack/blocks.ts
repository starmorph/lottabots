import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { List, ListItem, PhrasingContent, RootContent, Table } from 'mdast';

/** Block Kit shapes this module emits. Text elements are always literal: Slack never parses
 * `<!channel>`, `<@U…>` or links inside them, so bot output cannot mention or broadcast. */
type Style = { bold?: true; italic?: true; strike?: true; code?: true };
type Inline =
  | { type: 'text'; text: string; style?: Style }
  | { type: 'link'; url: string; text?: string; style?: Style };
type RichElement =
  | { type: 'rich_text_section'; elements: Inline[] }
  | { type: 'rich_text_preformatted'; elements: Inline[] }
  | { type: 'rich_text_quote'; elements: Inline[] }
  | {
      type: 'rich_text_list';
      style: 'bullet' | 'ordered';
      indent: number;
      offset?: number;
      elements: { type: 'rich_text_section'; elements: Inline[] }[];
    };
export type SlackBlock =
  | { type: 'rich_text'; elements: RichElement[] }
  | { type: 'divider' }
  | { type: 'context'; elements: { type: 'plain_text'; text: string; emoji: true }[] };
export type SlackPage = { text: string; blocks: SlackBlock[] };

const parser = unified().use(remarkParse).use(remarkGfm);
/** Slack caps a message at 50 blocks; text per block is kept well under its limits. */
const MAX_BLOCKS = 50;
const MAX_BLOCK_CHARS = 3000;
const MAX_PAGE_CHARS = 12000;
/** The fallback carries the whole page so a plain-text resend loses no content. */
const MAX_FALLBACK_CHARS = MAX_PAGE_CHARS + MAX_BLOCKS * 2;

const length = (text: string) => Array.from(text).length;

function chunks(text: string, size: number) {
  const points = Array.from(text),
    out: string[] = [];
  for (let at = 0; at < points.length; at += size) out.push(points.slice(at, at + size).join(''));
  return out.length ? out : [''];
}

function safeUrl(url: string) {
  try {
    return ['https:', 'http:', 'mailto:'].includes(new URL(url).protocol) ? url : undefined;
  } catch {
    return undefined;
  }
}

function plain(node: { type: string; value?: string; children?: unknown[] }): string {
  if (typeof node.value === 'string') return node.value;
  if (node.type === 'break') return '\n';
  return (node.children ?? []).map((child) => plain(child as typeof node)).join('');
}

/** Merge neighbouring text runs with the same style, e.g. text split around inline HTML. */
function merged(elements: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const element of elements) {
    const last = out.at(-1);
    if (
      last?.type === 'text' &&
      element.type === 'text' &&
      JSON.stringify(last.style ?? {}) === JSON.stringify(element.style ?? {})
    )
      out[out.length - 1] = { ...last, text: last.text + element.text };
    else out.push(element);
  }
  return out;
}

function inline(nodes: PhrasingContent[], style: Style = {}): Inline[] {
  return merged(inlineRuns(nodes, style));
}

function inlineRuns(nodes: PhrasingContent[], style: Style = {}): Inline[] {
  const out: Inline[] = [];
  const styled = Object.keys(style).length ? { style: { ...style } } : {};
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
      case 'html':
        if (node.value) out.push({ type: 'text', text: node.value, ...styled });
        break;
      case 'inlineCode':
        out.push({ type: 'text', text: node.value, style: { ...style, code: true } });
        break;
      case 'break':
        out.push({ type: 'text', text: '\n', ...styled });
        break;
      case 'strong':
        out.push(...inlineRuns(node.children, { ...style, bold: true }));
        break;
      case 'emphasis':
        out.push(...inlineRuns(node.children, { ...style, italic: true }));
        break;
      case 'delete':
        out.push(...inlineRuns(node.children, { ...style, strike: true }));
        break;
      case 'link': {
        const url = safeUrl(node.url),
          text = plain(node);
        if (url)
          out.push({ type: 'link', url, ...(text && text !== url ? { text } : {}), ...styled });
        else if (text) out.push({ type: 'text', text, ...styled });
        break;
      }
      case 'image': {
        const url = safeUrl(node.url);
        if (url) out.push({ type: 'link', url, text: node.alt || url, ...styled });
        break;
      }
      default: {
        const text = plain(node);
        if (text) out.push({ type: 'text', text, ...styled });
      }
    }
  }
  return out;
}

const join = (parts: Inline[][]) =>
  merged(
    parts.flatMap((part, i) => (i ? [{ type: 'text', text: '\n' } as Inline, ...part] : part)),
  );

function listElements(list: List, indent: number): RichElement[] {
  const style = list.ordered ? 'ordered' : 'bullet';
  const out: RichElement[] = [];
  let items: { type: 'rich_text_section'; elements: Inline[] }[] = [],
    counted = 0,
    first = 0;
  const flush = () => {
    if (!items.length) return;
    const offset = list.ordered ? (list.start ?? 1) - 1 + first : 0;
    out.push({
      type: 'rich_text_list',
      style,
      indent,
      ...(offset ? { offset } : {}),
      elements: items,
    });
    items = [];
  };
  for (const item of list.children as ListItem[]) {
    const mark = item.checked === true ? '☑ ' : item.checked === false ? '☐ ' : '';
    const parts: Inline[][] = [];
    const nested: List[] = [];
    for (const child of item.children) {
      if (child.type === 'list') nested.push(child);
      else if (child.type === 'paragraph' || child.type === 'heading')
        parts.push(inline(child.children));
      else parts.push([{ type: 'text', text: plain(child) }]);
    }
    const elements = join(parts);
    if (mark) {
      if (elements[0]?.type === 'text' && !elements[0].style)
        elements[0] = { ...elements[0], text: mark + elements[0].text };
      else elements.unshift({ type: 'text', text: mark });
    }
    if (!items.length) first = counted;
    items.push({ type: 'rich_text_section', elements });
    counted++;
    if (nested.length) {
      flush();
      for (const child of nested) out.push(...listElements(child, Math.min(indent + 1, 8)));
    }
  }
  flush();
  return out;
}

function table(node: Table) {
  const rows = node.children.map((row) => row.children.map((cell) => plain(cell).trim()));
  const widths =
    rows[0]?.map((_, column) => Math.max(...rows.map((row) => length(row[column] ?? '')))) ?? [];
  const line = (cells: string[]) =>
    cells
      .map((cell, column) => cell + ' '.repeat(widths[column] - length(cell)))
      .join('  ')
      .trimEnd();
  const [head, ...body] = rows;
  return [line(head), line(widths.map((width) => '-'.repeat(width))), ...body.map(line)].join('\n');
}

const rich = (element: RichElement): SlackBlock => ({ type: 'rich_text', elements: [element] });
const preformatted = (text: string) =>
  rich({ type: 'rich_text_preformatted', elements: [{ type: 'text', text }] });

/** Split preformatted text on line boundaries so each block stays under the size limit. */
function preformattedBlocks(text: string): SlackBlock[] {
  const blocks: SlackBlock[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    for (const piece of chunks(line, MAX_BLOCK_CHARS)) {
      if (current && length(current) + 1 + length(piece) > MAX_BLOCK_CHARS) {
        blocks.push(preformatted(current));
        current = piece;
      } else current = current ? current + '\n' + piece : piece;
    }
  }
  blocks.push(preformatted(current));
  return blocks;
}

function blockText(block: SlackBlock) {
  if (block.type !== 'rich_text') return '';
  const text = (elements: Inline[]) =>
    elements.map((element) => element.text ?? ('url' in element ? element.url : '')).join('');
  return block.elements
    .map((element) =>
      element.type === 'rich_text_list'
        ? element.elements
            .map(
              (item, i) =>
                '  '.repeat(element.indent) +
                (element.style === 'ordered' ? `${(element.offset ?? 0) + i + 1}. ` : '• ') +
                text(item.elements),
            )
            .join('\n')
        : text(element.elements),
    )
    .join('\n');
}

/** A pathological paragraph keeps its words but drops formatting rather than exceed limits. */
function bounded(block: SlackBlock): SlackBlock[] {
  const text = blockText(block);
  if (length(text) <= MAX_BLOCK_CHARS) return [block];
  return chunks(text, MAX_BLOCK_CHARS).map((part) =>
    rich({ type: 'rich_text_section', elements: [{ type: 'text', text: part }] }),
  );
}

function convert(node: RootContent): SlackBlock[] {
  switch (node.type) {
    case 'paragraph':
      return bounded(rich({ type: 'rich_text_section', elements: inline(node.children) }));
    case 'heading':
      return bounded(
        rich({ type: 'rich_text_section', elements: inline(node.children, { bold: true }) }),
      );
    case 'list':
      return bounded({ type: 'rich_text', elements: listElements(node, 0) });
    case 'code':
      return preformattedBlocks(node.value);
    case 'table':
      return preformattedBlocks(table(node));
    case 'blockquote':
      return bounded(
        rich({
          type: 'rich_text_quote',
          elements: join(
            node.children.map((child) =>
              child.type === 'paragraph' || child.type === 'heading'
                ? inline(child.children)
                : [{ type: 'text', text: plain(child) } as Inline],
            ),
          ),
        }),
      );
    case 'thematicBreak':
      return [{ type: 'divider' }];
    default: {
      const text = plain(node).trim();
      return text
        ? bounded(rich({ type: 'rich_text_section', elements: [{ type: 'text', text }] }))
        : [];
    }
  }
}

/** Convert bot Markdown into Block Kit blocks. Empty sections are dropped. */
export function slackBlocks(markdown: string): SlackBlock[] {
  return parser
    .parse(markdown)
    .children.flatMap(convert)
    .filter(
      (block) => block.type !== 'rich_text' || blockText(block).trim() || block.elements.length > 1,
    );
}

/** If Markdown conversion ever fails, still deliver the reply as literal text. */
function contentBlocks(markdown: string): SlackBlock[] {
  try {
    return slackBlocks(markdown);
  } catch {
    return chunks(markdown, MAX_BLOCK_CHARS).map((part) =>
      rich({ type: 'rich_text_section', elements: [{ type: 'text', text: part }] }),
    );
  }
}

function fallback(text: string) {
  const points = Array.from(text.trim());
  return points.length > MAX_FALLBACK_CHARS
    ? points.slice(0, MAX_FALLBACK_CHARS - 1).join('') + '…'
    : points.join('');
}

/** Split a bot reply into Slack messages: the bot's name first, then content blocks, each
 * message within Slack's block and size limits. Deterministic so outbox ids stay stable. */
export function slackReplyPages(botName: string, markdown: string): SlackPage[] {
  const blocks: SlackBlock[] = [
    { type: 'context', elements: [{ type: 'plain_text', text: botName || 'Bot', emoji: true }] },
    ...contentBlocks(markdown),
  ];
  const pages: SlackPage[] = [];
  let current: SlackBlock[] = [],
    size = 0;
  const flush = () => {
    if (!current.length) return;
    const body = current.map(blockText).filter(Boolean).join('\n\n');
    pages.push({ text: fallback(pages.length ? body : `${botName}: ${body}`), blocks: current });
    current = [];
    size = 0;
  };
  for (const block of blocks) {
    const chars = length(blockText(block));
    if (current.length >= MAX_BLOCKS || (current.length && size + chars > MAX_PAGE_CHARS)) flush();
    current.push(block);
    size += chars;
  }
  flush();
  return pages;
}
