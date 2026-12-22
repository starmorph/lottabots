import test from 'node:test';
import assert from 'node:assert/strict';
import { guestRuntime } from './helpers/guest-runtime.ts';
import type {
  AgentOptions,
  Checkpoint,
  ModelResult,
  TranscriptMessage,
} from '../shared/contracts/model.ts';

const state = { mode: 'agent', taskId: 'task-1', prompt: 'Run the checks', epoch: 1 };
const call = (id: string, name: string): ModelResult => ({
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id, name, input: {} }],
});
const answer = (text: string): ModelResult => ({
  stop_reason: 'end_turn',
  content: [{ type: 'text', text }],
});

/** Journals operations by key like the host, so a resume replays a saved model turn. */
function durable(journal = new Map<string, unknown>()) {
  let saved: Checkpoint | null = null;
  const recovery: NonNullable<AgentOptions['recovery']> = {
    deliveryVersion: 2,
    load: async () => saved,
    checkpoint: async (next) => {
      saved = next;
    },
    run: async <T>(key: string, _input: unknown, fn: () => Promise<T>): Promise<T> => {
      if (!journal.has(key)) journal.set(key, await fn());
      return journal.get(key) as T;
    },
  };
  return recovery;
}

test('durable guest returns an unoffered tool call to the model instead of failing the task', async (t) => {
  // A granted connector's tool names appear in the prompt, so a model can call
  // one directly instead of through call_connector_tool. Nothing runs, so the
  // outcome is certain and the model can correct itself.
  let turn = 0;
  let followUp: TranscriptMessage | undefined;
  const result = await guestRuntime(t, {
    recovery: durable(),
    getState: async () => state,
    event: async () => null,
    action: async () => assert.fail('no computer'),
    tool: async () => assert.fail('an unoffered tool must not run'),
    modelRequest: async (messages) => {
      if (turn++ === 0) return call('notion', 'notion-search');
      followUp = messages.at(-1);
      return answer('Used call_connector_tool instead.');
    },
  }).run();

  assert.equal(result, 'Used call_connector_tool instead.');
  assert.equal(turn, 2);
  assert.deepEqual(followUp, {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'notion',
        is_error: true,
        content: [{ type: 'text', text: 'Tool notion-search is unavailable for this task.' }],
      },
    ],
  });
});

test('resuming a task whose saved model turn called an unoffered tool continues past it', async (t) => {
  // Tasks that already failed this way hold the bad turn in their journal.
  // Continuing replays it without a new model request; it must not fail again.
  const journal = new Map<string, unknown>([['model:0', call('notion', 'notion-search')]]);
  const requests: number[] = [];
  const result = await guestRuntime(t, {
    recovery: durable(journal),
    getState: async () => state,
    event: async () => null,
    action: async () => assert.fail('no computer'),
    tool: async () => assert.fail('an unoffered tool must not run'),
    modelRequest: async () => {
      requests.push(requests.length);
      return answer('Done.');
    },
  }).run();

  assert.equal(result, 'Done.');
  assert.deepEqual(requests, [0], 'only the turn after the replayed one reaches the model');
});
