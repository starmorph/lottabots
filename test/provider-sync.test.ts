import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkflowSetupState } from '../shared/contracts/workflow-setup.ts';
import { syncProvider } from '../web/lib/provider-sync.ts';

const initial: WorkflowSetupState = {
  provider: 'anthropic',
  status: 'idle',
  revision: 'a',
  canSwitch: true,
  commit: 'commit',
  slug: 'example',
};
const ready: WorkflowSetupState = {
  ...initial,
  target: 'openai',
  revision: 'b',
  connection: 'verified',
  directory: { provider: 'openai', ids: ['gpt-example'] },
};
const tick = async () => {};
test('one click tests and saves only the selected provider under the verified revision', async () => {
  const actions: unknown[] = [];
  const result = await syncProvider(
    'openai',
    initial,
    async (payload) => {
      actions.push(payload);
      return payload?.action === 'test'
        ? { ...ready, connection: 'checking', directory: undefined }
        : ready;
    },
    tick,
  );
  assert.equal(result.provider, initial.provider);
  assert.deepEqual(actions, [
    { action: 'test', provider: 'openai', revision: 'a' },
    undefined,
    { action: 'publish-provider', provider: 'openai', revision: 'b' },
  ]);
});
test('failed or superseded checks never publish another provider’s list', async () => {
  for (const bad of [
    { revision: 'c' },
    { provider: 'openai' },
    { target: 'anthropic' },
    { connection: 'missing' },
    { connection: 'rejected' },
    { connection: 'uncertain' },
    { directory: undefined },
    { directory: { provider: 'anthropic', ids: ['claude-test'] } },
  ] satisfies Partial<WorkflowSetupState>[]) {
    const actions: string[] = [];
    await assert.rejects(
      syncProvider(
        'openai',
        initial,
        async (payload) => {
          if (payload) actions.push(payload.action);
          return payload ? { ...ready, connection: 'checking' } : { ...ready, ...bad };
        },
        tick,
      ),
    );
    assert.deepEqual(actions, ['test']);
  }
});
test('an uncertain provider save is never retried or reported as a successful connection', async () => {
  let saves = 0;
  await assert.rejects(
    syncProvider(
      'openai',
      initial,
      async (payload) => {
        if (payload?.action === 'publish-provider') {
          saves++;
          throw Error('save failed');
        }
        return ready;
      },
      tick,
    ),
    /save failed/,
  );
  assert.equal(saves, 1);
});
