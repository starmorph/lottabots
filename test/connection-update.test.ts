import test from 'node:test';
import assert from 'node:assert/strict';
import { finishConnectionUpdate } from '../src/installation/connection-update.ts';
import type { WorkflowSetupState } from '../shared/contracts/workflow-setup.ts';

const release: WorkflowSetupState = {
  status: 'building',
  target: 'openai',
  provider: 'anthropic',
  revision: 'release',
  canSwitch: true,
  slug: 'test',
  commit: 'test',
  identity: { workflowId: 'wfl-test', workspaceId: 'tea-test' },
};
const checking: WorkflowSetupState = {
  ...release,
  status: 'ready',
  revision: 'check',
  connection: 'checking',
};
const verified: WorkflowSetupState = {
  ...checking,
  connection: 'verified',
  directory: { provider: 'openai', ids: ['gpt-4o'] },
};

for (const scenario of [
  'success',
  'failed release',
  'lost owner',
  'wrong provider',
  'uncertain check',
  'changed revision',
  'changed workflow',
  'timeout',
]) {
  test('connection maintenance: ' + scenario, async () => {
    let checks = 0,
      saves = 0;
    const run = finishConnectionUpdate(
      {
        currentState: checking,
        status: async (): Promise<WorkflowSetupState> => {
          if (!checks) {
            if (scenario === 'changed revision') return { ...release, revision: 'other' };
            if (scenario === 'timeout') return release;
            return { ...release, status: scenario === 'failed release' ? 'failed' : 'ready' };
          }
          if (scenario === 'wrong provider')
            return { ...verified, directory: { provider: 'anthropic', ids: [] } };
          if (scenario === 'changed workflow')
            return { ...verified, identity: { workflowId: 'wfl-other', workspaceId: 'tea-test' } };
          if (scenario === 'uncertain check') return { ...checking, connection: 'uncertain' };
          return verified;
        },
        test: async (input) => {
          checks++;
          assert.deepEqual(input, { action: 'test', provider: 'openai', revision: 'release' });
          return { code: 202, body: checking };
        },
      },
      release,
      async () => scenario !== 'lost owner' || !checks,
      async (directory) => {
        saves++;
        assert.deepEqual(directory, verified.directory);
      },
      async () => {},
    );
    if (scenario === 'success') await run;
    else await assert.rejects(run);
    assert.equal(
      checks,
      ['failed release', 'changed revision', 'timeout'].includes(scenario) ? 0 : 1,
    );
    assert.equal(saves, scenario === 'success' ? 1 : 0);
  });
}
