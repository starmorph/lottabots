import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSystemPrompt, runAgent } from '../src/agent.ts';
import { Session, validateAction } from '../src/session.ts';
import { executeOpenAIComputer } from '../src/providers/computer.ts';
import type { TranscriptMessage } from '../shared/contracts/model.ts';

const state = {
  prompt: 'Navigate in Chromium',
  mode: 'agent',
  epoch: 3,
  enabledTools: ['computer'],
  desktop: { status: 'ready', stopped: false },
};

test('a ready desktop explains that typing pastes and navigation requires an explicit Return', () => {
  const prompt = buildSystemPrompt(state);
  assert.match(prompt, /clipboard paste/i);
  assert.match(prompt, /URL without a trailing newline/);
  assert.match(prompt, /separate .*Return/);
  assert.doesNotMatch(buildSystemPrompt({ ...state, desktop: null }), /clipboard paste/i);
});

async function drive(text: string, key?: string, denied = false) {
  const commands: unknown[] = [];
  let history: TranscriptMessage[] = [];
  let turn = 0;
  const session = new Session();
  session.status = 'ready';
  session.mode = 'agent';
  session.epoch = state.epoch;
  await runAgent({
    getState: async () => state,
    event: async () => {},
    tool: async () => assert.fail('unexpected non-desktop tool'),
    action: async (input, epoch) => {
      const action = validateAction(input);
      if (action.action === 'screenshot') return { jpeg: 'aW1hZ2U=' };
      if (denied && action.action === 'type') return { error: 'Action denied' };
      const pending = session.command(input, 'agent', epoch);
      const cmd = session.next();
      assert.ok(cmd);
      commands.push(cmd.action);
      session.ack(cmd.id, { text: 'OK' });
      return pending;
    },
    modelRequest: async (messages) => {
      if (turn++ === 0)
        return {
          stop_reason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'paste', name: 'computer', input: { action: 'type', text } },
            ...(key
              ? [
                  {
                    type: 'tool_use' as const,
                    id: 'key',
                    name: 'computer',
                    input: { action: 'key', text: key },
                  },
                ]
              : []),
          ],
        };
      history = messages;
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done' }] };
    },
  });
  const results = history.flatMap((m) => m.content).filter((b) => b.type === 'tool_result');
  return { commands, results };
}

test('newlines remain clipboard content and the model learns that no key was pressed', async () => {
  for (const text of ['https://example.test/\n', 'first\r\nsecond\r\n', '\n']) {
    const { commands, results } = await drive(text);
    assert.deepEqual(commands, [{ action: 'type', text }]);
    assert.match(JSON.stringify(results), /no Enter keypress/i);
    assert.doesNotMatch(JSON.stringify(results), /example\.test|first|second/);
  }
});

test('one explicit Enter produces one Return, preserving chords and literal pasted text', async () => {
  for (const key of ['Enter', 'ENTER', 'Return']) {
    const { commands } = await drive('Enter', key);
    assert.deepEqual(commands, [
      { action: 'type', text: 'Enter' },
      { action: 'key', text: 'Return' },
    ]);
  }
  assert.equal(
    validateAction({ action: 'key', text: 'ctrl+Enter KP_Enter' }).text,
    'ctrl+Return KP_Enter',
  );
  assert.throws(() => validateAction({ action: 'key', text: 'Enter\n' }));
});

test('a denied paste prevents the following Return in both desktop protocols', async () => {
  const { commands, results } = await drive('blocked', 'Return', true);
  assert.deepEqual(commands, []);
  assert.deepEqual(
    results.map((r) => r.is_error),
    [true, true],
  );
  const actions: unknown[] = [];
  await assert.rejects(
    executeOpenAIComputer({
      call: {
        type: 'tool_use',
        id: 'batch',
        name: 'computer',
        input: {
          actions: [
            { type: 'type', text: 'blocked' },
            { type: 'keypress', keys: ['ENTER'] },
          ],
        },
      },
      epoch: state.epoch,
      getState: async () => state,
      action: async (input) => {
        actions.push(input);
        return { error: 'Action denied' };
      },
    }),
    /not retried/,
  );
  assert.deepEqual(actions, [{ action: 'type', text: 'blocked' }]);
});
