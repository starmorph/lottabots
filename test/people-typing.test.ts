import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryTypingStore, TYPING_TTL_MS } from '../src/multiplayer/typing.ts';

const maya = { id: 'maya', label: 'Maya Lin' },
  jordan = { id: 'jordan', label: 'Jordan Park' };

test('typing signals expire, clear, and list oldest first', async () => {
  let now = 1_000;
  const store = new MemoryTypingStore(() => now);
  await store.touch('c1', maya);
  now += 100;
  await store.touch('c1', jordan);
  await store.touch('c2', jordan);
  assert.deepEqual((await store.typing(['c1', 'c2', 'c3'])).get('c1'), [maya, jordan]);
  assert.equal((await store.typing(['c3'])).size, 0);

  // Refreshing keeps a person's place in line; clearing removes them at once.
  now += TYPING_TTL_MS - 200;
  await store.touch('c1', maya);
  assert.deepEqual((await store.typing(['c1'])).get('c1'), [maya, jordan]);
  await store.clear('c2', jordan.id);
  assert.equal((await store.typing(['c2'])).has('c2'), false);

  // Jordan stopped refreshing, so only Maya remains once the signal lapses.
  now += 200;
  assert.deepEqual((await store.typing(['c1'])).get('c1'), [maya]);
  now += TYPING_TTL_MS;
  assert.equal((await store.typing(['c1'])).has('c1'), false);
});
