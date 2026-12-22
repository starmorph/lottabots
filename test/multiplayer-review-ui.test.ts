import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transformWithOxc } from 'vite';
import type { MultiplayerThread } from '../shared/contracts/multiplayer.ts';

const thread: MultiplayerThread = {
  id: 'draft-test',
  bot: {
    id: 'atlas',
    name: 'Atlas',
    owner: { id: 'alice', label: 'Alice Chen' },
    company: { id: 'company', name: 'Company' },
    visibility: 'company',
    access: 'request',
    description: '',
    policyRevision: 1,
    joined: false,
    ownerCanView: true,
    acceptsBotRequests: true,
  },
  sourceBot: { id: 'builder', name: 'Bot builder' },
  requester: { id: 'me', label: 'Bob' },
  title: 'Launch review',
  participants: [],
  status: 'draft',
  createdAt: 1,
  updatedAt: 1,
  expiresAt: Number.MAX_SAFE_INTEGER,
  lastMessage: 'Review this brief',
  ownerCanView: true,
  canApprove: true,
  canCancel: true,
  canSend: false,
  canManageParticipants: false,
  archived: false,
  messages: [],
  artifacts: [],
  tasks: [],
};
const require = createRequire(import.meta.url);
let source = await readFile(
  new URL('../web/features/multiplayer/RequestReview.tsx', import.meta.url),
  'utf8',
);
source = source
  .replace(
    "import { ArrowRight, Check } from 'lucide-react';",
    'const ArrowRight=()=>null,Check=()=>null;',
  )
  .replace(
    "import { LoadingLabel } from '../../components/loading';",
    'const LoadingLabel=({children})=>children;',
  )
  .replace("import './request-review.css';", '');
const { code } = await transformWithOxc(
  `import React from ${JSON.stringify(pathToFileURL(require.resolve('react')).href)};\n${source}`,
  'request-review.tsx',
  { jsx: { runtime: 'classic' } },
);
const loaded = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const render: unknown = loaded.RequestReview;
function markup(patch: Partial<MultiplayerThread>, executionEnabled = true) {
  if (typeof render !== 'function') throw new Error('Missing request renderer');
  const element: unknown = render({
    thread: { ...thread, ...patch },
    busy: false,
    executionEnabled,
    onReview: async () => {},
    onCancel: async () => {},
    children: 'Exact request preview',
  });
  if (element === null) return '';
  assert.ok(isValidElement(element));
  return renderToStaticMarkup(element);
}
test('fresh draft has no approval card or sent-looking transcript wrapper', () => {
  assert.equal(markup({}), '');
});
test('unconfirmed delivery offers only an explicit same-message retry', () => {
  const html = markup({ canCancel: false });
  assert.match(html, /Delivery is unconfirmed/);
  assert.match(html, />Finish sending</);
  assert.doesNotMatch(html, /Discard|Approve|Nothing has been shared|Approval steps/);
});
test('recipient approval and requester waiting are compact inline chat states', () => {
  const incoming = markup({ status: 'pending' });
  assert.match(incoming, /Approve and start/);
  assert.match(incoming, />Decline</);
  assert.doesNotMatch(incoming, /<h[123]|<ol|Discard draft/);
  const waiting = markup({ status: 'pending', canApprove: false });
  assert.match(waiting, /Waiting for Alice Chen/);
  assert.match(waiting, /Cancel request/);
  assert.doesNotMatch(waiting, /Approve and start|>Decline<|Discard draft/);
});

test('paused execution blocks work approval and sending while decline remains available', () => {
  const { document } = parseHTML(markup({ status: 'pending' }, false));
  const buttons = [...document.querySelectorAll('button')];
  assert.equal(
    buttons
      .find((button) => button.textContent?.trim() === 'Approve and start')
      ?.hasAttribute('disabled'),
    true,
  );
  assert.equal(
    buttons.find((button) => button.textContent?.trim() === 'Decline')?.hasAttribute('disabled'),
    false,
  );
  const unconfirmed = parseHTML(markup({ canCancel: false }, false)).document;
  assert.equal(unconfirmed.querySelector('button')?.hasAttribute('disabled'), true);
});
