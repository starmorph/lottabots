import test from 'node:test';
import assert from 'node:assert/strict';
import { slackBlocks, slackReplyPages } from '../src/slack/blocks.ts';

const section = (...elements: unknown[]) => ({ type: 'rich_text_section', elements });
const rich = (...elements: unknown[]) => ({ type: 'rich_text', elements });

test('paragraphs keep bold, italic, strike, inline code and safe links', () => {
  assert.deepEqual(
    slackBlocks('Hi **bold** _it_ ~~gone~~ `code` [docs](https://render.com/docs) [x](javascript:alert(1))'),
    [
      rich(
        section(
          { type: 'text', text: 'Hi ' },
          { type: 'text', text: 'bold', style: { bold: true } },
          { type: 'text', text: ' ' },
          { type: 'text', text: 'it', style: { italic: true } },
          { type: 'text', text: ' ' },
          { type: 'text', text: 'gone', style: { strike: true } },
          { type: 'text', text: ' ' },
          { type: 'text', text: 'code', style: { code: true } },
          { type: 'text', text: ' ' },
          { type: 'link', url: 'https://render.com/docs', text: 'docs' },
          { type: 'text', text: ' x' },
        ),
      ),
    ],
  );
});

test('headings become bold lines, not header blocks', () => {
  assert.deepEqual(slackBlocks('## What I can **help** with'), [
    rich(
      section({ type: 'text', text: 'What I can help with', style: { bold: true } }),
    ),
  ]);
});

test('nested and ordered lists keep indent and numbering', () => {
  assert.deepEqual(slackBlocks('3. first\n   - inner\n4. second\n\n- [x] done'), [
    rich(
      {
        type: 'rich_text_list',
        style: 'ordered',
        indent: 0,
        offset: 2,
        elements: [section({ type: 'text', text: 'first' })],
      },
      {
        type: 'rich_text_list',
        style: 'bullet',
        indent: 1,
        elements: [section({ type: 'text', text: 'inner' })],
      },
      {
        type: 'rich_text_list',
        style: 'ordered',
        indent: 0,
        offset: 3,
        elements: [section({ type: 'text', text: 'second' })],
      },
    ),
    rich({
      type: 'rich_text_list',
      style: 'bullet',
      indent: 0,
      elements: [section({ type: 'text', text: '☑ done' })],
    }),
  ]);
});

test('code, quotes, rules and tables map to their Block Kit forms', () => {
  assert.deepEqual(
    slackBlocks('```ts\nconst a = 1;\n```\n\n> quoted **text**\n\n---\n\n| Team | Owner |\n| - | - |\n| Infra | Ana |'),
    [
      rich({ type: 'rich_text_preformatted', elements: [{ type: 'text', text: 'const a = 1;' }] }),
      rich({
        type: 'rich_text_quote',
        elements: [
          { type: 'text', text: 'quoted ' },
          { type: 'text', text: 'text', style: { bold: true } },
        ],
      }),
      { type: 'divider' },
      rich({
        type: 'rich_text_preformatted',
        elements: [{ type: 'text', text: 'Team   Owner\n-----  -----\nInfra  Ana' }],
      }),
    ],
  );
});

test('Slack control syntax in bot output stays literal text', () => {
  assert.deepEqual(slackBlocks('ping <!channel> and <@U123>'), [
    rich(section({ type: 'text', text: 'ping <!channel> and <@U123>' })),
  ]);
});

test('replies page by block count with the bot name first and a plain fallback', () => {
  const markdown = Array.from({ length: 70 }, (_, i) => `Paragraph **${i}**`).join('\n\n');
  const pages = slackReplyPages('Rendy', markdown);
  assert.equal(pages.length, 2);
  assert.deepEqual(pages[0].blocks[0], {
    type: 'context',
    elements: [{ type: 'plain_text', text: 'Rendy', emoji: true }],
  });
  assert.ok(pages.every((page) => page.blocks.length <= 50));
  assert.equal(pages[1].blocks[0].type, 'rich_text');
  assert.match(pages[0].text, /^Rendy: Paragraph 0/);
  assert.ok(!pages[0].text.includes('**'));
  assert.equal(pages.flatMap((page) => page.blocks).length, 71);
});

test('long code blocks split into blocks of at most 3000 characters', () => {
  const code = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
  const blocks = slackBlocks('```\n' + code + '\n```');
  assert.ok(blocks.length > 1);
  for (const block of blocks) {
    const text = JSON.stringify(block);
    assert.ok(text.length < 3300, `block too long: ${text.length}`);
  }
  const joined = blocks
    .map((block) => (block as { elements: { elements: { text: string }[] }[] }).elements[0].elements[0].text)
    .join('\n');
  assert.equal(joined, code);
});

test('paging is deterministic so outbox ids stay stable', () => {
  const markdown = '# Title\n\n' + '- item\n'.repeat(120);
  assert.deepEqual(slackReplyPages('Rendy', markdown), slackReplyPages('Rendy', markdown));
});

test('the plain fallback carries the whole page, including list markers', () => {
  const paragraphs = ['a', 'b', 'c'].map((letter) => `${letter}${'x'.repeat(2000)}`);
  const [page] = slackReplyPages(
    'Rendy',
    `${paragraphs.join('\n\n')}\n\n1. first\n2. second\n\n- bullet`,
  );
  for (const paragraph of paragraphs) assert.ok(page.text.includes(paragraph));
  assert.match(page.text, /1\. first\n2\. second\n\n• bullet$/);
});
