import test from 'node:test';
import assert from 'node:assert/strict';
import { relayTimeoutMs } from '../src/worker-relay.ts';
import { TOOL_DEADLINE_MS } from '../src/connections/limits.ts';

test('the worker waits past the web service tool deadline instead of deciding the outcome itself', () => {
  // If the worker gives up first, a call the web service is still running becomes
  // unconfirmed and fails the task. The web service reports its own deadline.
  assert.ok(relayTimeoutMs('tool') > TOOL_DEADLINE_MS);
});

test('other relay operations keep their existing timeouts', () => {
  assert.equal(relayTimeoutMs('action'), 20_000);
  assert.equal(relayTimeoutMs('context'), 15_000);
  assert.equal(relayTimeoutMs('event'), 15_000);
});
