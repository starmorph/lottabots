import test from 'node:test';
import assert from 'node:assert/strict';
import {
  type MultiplayerView,
  multiplayerViewFromSearch,
  multiplayerViewSearch,
  parseMultiplayerViewSearch,
} from '../web/features/multiplayer/view-search.ts';

test('every collaboration view survives a round trip through the URL', () => {
  const views: MultiplayerView[] = [
    { kind: 'directory' },
    { kind: 'inbox' },
    { kind: 'people' },
    { kind: 'people', personId: 'alice' },
    { kind: 'bot', id: 'atlas' },
    { kind: 'bot', id: 'atlas', ownerId: 'alice', compose: 'request' },
    { kind: 'bot', id: 'atlas', compose: 'chat' },
    { kind: 'thread', id: 'thread-1' },
    { kind: 'conversation', id: 'conv-1' },
  ];
  for (const view of views) {
    const params = new URLSearchParams(multiplayerViewSearch(view));
    const reloaded = parseMultiplayerViewSearch(Object.fromEntries(params));
    assert.deepEqual(multiplayerViewFromSearch(reloaded), view);
  }
});

test('untrusted or incomplete view params fall back to the bot', () => {
  for (const search of [
    {},
    { view: 'admin' },
    { view: 'conversation' },
    { view: 'bot', id: '' },
    { view: 'thread', id: 42 },
    { view: 'thread', id: 'x'.repeat(201) },
  ]) {
    assert.deepEqual(parseMultiplayerViewSearch(search), {});
  }
  assert.deepEqual(
    parseMultiplayerViewSearch({ view: 'people', id: 'stray', compose: 'request', bot: 'atlas' }),
    { view: 'people' },
    'params that do not belong to the view are dropped',
  );
});

test('closing the view leaves no collaboration params behind', () => {
  assert.deepEqual(multiplayerViewSearch(null), {});
});
