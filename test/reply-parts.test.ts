import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitReplyParts,
  replyPartId,
  joinedReplyText,
  REPLY_BREAK,
  MAX_REPLY_PARTS,
} from '../shared/contracts/reply-parts.ts';

void test('authored boundaries group semantic sections without splitting headings or long text', () => {
  const overview =
    '# Overview\n\nWhat it does.\n\n## Stack\n\n| Area | Technology |\n| --- | --- |\n| Runtime | Node |';
  const architecture =
    '## Structure\n\n```text\nsrc/\n  app.ts\n```\n\n## Ownership\n\nCode owns routes; CMS owns content.';
  assert.deepEqual(splitReplyParts(`${overview}\n\n${REPLY_BREAK}\n\n${architecture}`), [
    overview,
    architecture,
  ]);
  assert.deepEqual(
    splitReplyParts(
      '## One\n\n' + 'Long paragraph. '.repeat(2000) + '\n\n## Two\n\nStill the same message.',
    ),
    ['## One\n\n' + 'Long paragraph. '.repeat(2000) + '\n\n## Two\n\nStill the same message.'],
  );
});

void test('Markdown code, tables, lists and quotations keep literal delimiter examples', () => {
  for (const text of [
    `\`\`\`html\n${REPLY_BREAK}\n\`\`\``,
    `~~~~html\n${REPLY_BREAK}\n~~~\n${REPLY_BREAK}\n~~~~`,
    `    ${REPLY_BREAK}`,
    `> ${REPLY_BREAK}`,
    `- ${REPLY_BREAK}`,
    `| Marker | Meaning |\n| --- | --- |\n| ${REPLY_BREAK} | Example |`,
    `Use \`${REPLY_BREAK}\` as an example.`,
  ])
    assert.deepEqual(splitReplyParts(text), [text]);
  const fenced = `\`\`\`html\n${REPLY_BREAK}\n\`\`\``;
  assert.deepEqual(splitReplyParts(`${fenced}\n\n${REPLY_BREAK}\n\nAfter code.`), [
    fenced,
    'After code.',
  ]);
});

void test('every streamed delimiter prefix stays hidden and stable part IDs survive completion', () => {
  for (let length = 1; length <= REPLY_BREAK.length; length++)
    assert.deepEqual(
      splitReplyParts(`First\n\n${REPLY_BREAK.slice(0, length)}`, { streaming: true }),
      ['First'],
    );
  assert.deepEqual(splitReplyParts(`First\n\n${REPLY_BREAK}\n\nSecond`, { streaming: true }), [
    'First',
    'Second',
  ]);
  assert.equal(replyPartId('reply-task-0', 0), 'reply-task-0');
  assert.equal(replyPartId('reply-task-0', 1), 'reply-task-0-part-1');
  assert.throws(() => replyPartId('reply-task-0', MAX_REPLY_PARTS));
  assert.deepEqual(splitReplyParts(`First\n\n${REPLY_BREAK}`), ['First']);
});

void test('empty parts disappear and excessive authored boundaries merge without losing content', () => {
  const text = Array.from({ length: 18 }, (_, index) => `Section ${index}`).join(
    `\n\n${REPLY_BREAK}\n\n`,
  );
  const parts = splitReplyParts(text);
  assert.equal(parts.length, MAX_REPLY_PARTS);
  assert.equal(
    parts.at(-1),
    Array.from({ length: 7 }, (_, index) => `Section ${index + 11}`).join('\n\n'),
  );
  assert.equal(
    joinedReplyText(text),
    Array.from({ length: 18 }, (_, index) => `Section ${index}`).join('\n\n'),
  );
  assert.deepEqual(
    splitReplyParts(
      `${REPLY_BREAK}\n\nFirst\n\n${REPLY_BREAK}\n${REPLY_BREAK}\nSecond\n${REPLY_BREAK}`,
    ),
    ['First', 'Second'],
  );
});
