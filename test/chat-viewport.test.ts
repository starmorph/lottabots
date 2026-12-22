import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { visibleChatId, watchChatViewport } from '../web/lib/chat-viewport.ts';

test('only focused, visible and settled chat logs acknowledge saved messages', (t) => {
  const { window, document } = parseHTML(
    '<html><body><main><p data-chat-id="old"></p><p data-chat-id="latest"></p><p data-chat-id="virtual"></p></main></body></html>',
  );
  const root = document.querySelector('main');
  assert.ok(root);
  let focused = false;
  Object.defineProperty(document, 'hasFocus', { value: () => focused });
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  for (const [name, value] of Object.entries({ window, document })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const rectangle = (bottom: number) => ({
    top: 0,
    bottom,
    right: 200,
    left: 0,
    width: 200,
    height: bottom,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  root.getBoundingClientRect = () => rectangle(200);
  let bottom = 195;
  for (const item of root.querySelectorAll<HTMLElement>('[data-chat-id]'))
    item.getBoundingClientRect = () => rectangle(item.dataset.chatId === 'latest' ? bottom : 100);
  const target = new Set(['latest']);
  assert.equal(visibleChatId(root, target), undefined);
  assert.equal(visibleChatId(root, new Set(['old', 'latest'])), 'old');
  bottom = 170;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reads: string[] = [];
  const stop = watchChatViewport(root, () => {
    const id = visibleChatId(root, target);
    if (id) reads.push(id);
  });
  t.mock.timers.tick(500);
  focused = true;
  root.setAttribute('inert', '');
  window.dispatchEvent(new window.Event('focus'));
  t.mock.timers.tick(500);
  root.removeAttribute('inert');
  Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
  document.dispatchEvent(new window.Event('visibilitychange'));
  t.mock.timers.tick(500);
  assert.deepEqual(reads, []);
  Object.defineProperty(document, 'visibilityState', { value: 'visible' });
  document.dispatchEvent(new window.Event('visibilitychange'));
  t.mock.timers.tick(400);
  root.dispatchEvent(new window.Event('scroll'));
  t.mock.timers.tick(400);
  assert.deepEqual(reads, []);
  t.mock.timers.tick(100);
  assert.deepEqual(reads, ['latest']);
  root.dispatchEvent(new window.Event('scroll'));
  stop();
  t.mock.timers.tick(500);
  assert.deepEqual(reads, ['latest']);
});
