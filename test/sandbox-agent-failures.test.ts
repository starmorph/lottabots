import test from 'node:test';
import assert from 'node:assert/strict';
import { guestRuntime } from './helpers/guest-runtime.ts';
import type { AgentOptions, ModelResult } from '../shared/contracts/model.ts';

const state = { mode: 'agent', taskId: 'task-1', prompt: 'Run the checks', epoch: 1 };
const base: Omit<AgentOptions, 'modelRequest'> = {
  getState: async () => state,
  event: async () => null,
  action: async () => assert.fail('no computer'),
  tool: async () => ({ ok: true }),
};

test('a guest that reaches the turn limit reports that reason instead of a generic failure', async (t) => {
  let turn = 0;
  const call = (): ModelResult => ({
    stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: `call-${turn++}`, name: 'list_notes', input: {} }],
  });
  await assert.rejects(guestRuntime(t, { ...base, modelRequest: async () => call() }).run(), {
    message: 'Stopped after 40 model turns. Inspect the desktop before continuing.',
  });
});

test('an unexpected stop reason is forwarded only as a short identifier', async (t) => {
  const stop = (stop_reason: string): AgentOptions['modelRequest'] => async () => ({
    stop_reason,
    content: [{ type: 'text', text: 'partial' }],
  });
  await assert.rejects(guestRuntime(t, { ...base, modelRequest: stop('max_tokens') }).run(), {
    message: 'Agent stopped unexpectedly: max_tokens',
  });
  await assert.rejects(
    guestRuntime(t, { ...base, modelRequest: stop('quoted task text: SECRET') }).run(),
    { message: 'Agent stopped unexpectedly: unrecognized' },
  );
});
