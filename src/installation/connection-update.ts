import { setTimeout as delay } from 'node:timers/promises';
import type { WorkflowSetupState } from '../../shared/contracts/workflow-setup.ts';
import type { ModelDirectory } from '../../shared/contracts/model-directory.ts';
import type { RuntimeConfig } from '../runtime-types.ts';

type Setup = NonNullable<RuntimeConfig['workflowSetup']>;

// Keep the coordinator in charge even if the owner closes the tab. Poll only
// the accepted operation. A timeout or ambiguous result never replays a write.
export async function finishConnectionUpdate(
  setup: Pick<Setup, 'currentState' | 'status' | 'test'>,
  released: WorkflowSetupState,
  authorize: () => Promise<boolean>,
  save: (directory: ModelDirectory) => Promise<void>,
  wait: () => Promise<void> = () => delay(2500, undefined, { ref: false }),
) {
  const provider = released.target;
  if (!provider || !released.identity) throw Error('Missing release target');
  const poll = async (initial: WorkflowSetupState, checking: boolean) => {
    let state = initial;
    for (let n = 0; n < 150; n++) {
      if (
        state.revision !== initial.revision ||
        state.target !== provider ||
        state.identity?.workflowId !== released.identity?.workflowId
      )
        throw Error('Workflow changed');
      if (
        checking
          ? state.connection !== 'checking'
          : !['building', 'registering', 'saving'].includes(state.status)
      )
        return state;
      await wait();
      state = await setup.status();
    }
    throw Error('Timed out waiting for Render');
  };
  const ready = await poll(released, false);
  if (ready.status !== 'ready' || !(await authorize())) throw Error('Release not ready');
  const test = await setup.test({ action: 'test', provider, revision: ready.revision }, authorize);
  if (test.code !== 202) throw Error('Check not confirmed');
  const verified = await poll(setup.currentState, true);
  if (
    verified.connection !== 'verified' ||
    verified.directory?.provider !== provider ||
    !(await authorize())
  )
    throw Error('Connection not verified');
  await save(verified.directory);
}
