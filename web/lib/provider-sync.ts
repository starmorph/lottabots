import type { ModelProvider } from '../../shared/contracts/model-settings.ts';
import type { WorkflowSetupState } from '../../shared/contracts/workflow-setup.ts';

type Operation = 'test' | 'publish-provider';
type Request = (payload?: {
  action: Operation;
  verifyModel?: string;
  reuseModel?: string;
  confirmed?: boolean;
  revision: string;
  provider: ModelProvider;
}) => Promise<WorkflowSetupState>;

export class ModelTestFailure extends Error {
  readonly state: WorkflowSetupState;
  constructor(state: WorkflowSetupState) {
    super('This model didn’t pass the tool and image test.');
    this.state = state;
  }
}

// One explicit owner action, one dispatch. Only read the status while the check is pending.
export async function syncProvider(
  provider: ModelProvider,
  initial: WorkflowSetupState,
  request: Request,
  pause: () => Promise<void>,
  publish = initial.canSwitch,
  verifyModel?: string,
  reuse = false,
) {
  if (reuse && (!verifyModel || !initial.reusable?.some((c) => c.model === verifyModel)))
    throw Error('Refresh the model list to check this result.');
  let state = await request({
    action: 'test',
    provider,
    revision: initial.revision,
    ...(reuse ? { reuseModel: verifyModel } : verifyModel ? { verifyModel, confirmed: true } : {}),
  });
  const revision = state.revision;
  for (let poll = 0; state.connection === 'checking' && poll < (verifyModel ? 180 : 60); poll++) {
    await pause();
    state = await request();
  }
  if (
    state.revision !== revision ||
    state.provider !== initial.provider ||
    state.target !== provider
  )
    throw Error('Another provider check started. Check the latest list before continuing.');
  if (
    state.connection === 'incompatible' &&
    verifyModel &&
    state.failedModel === verifyModel &&
    state.directory?.provider === provider &&
    state.directory.ids.includes(verifyModel)
  )
    throw new ModelTestFailure(state);
  if (state.connection === 'incompatible')
    throw Error(
      'This model didn’t pass the tool and image test. Check provider access and credits, or choose another model.',
    );
  if (state.connection === 'missing')
    throw Error(
      'Missing credentials. Check the Workflow settings in Render and release your changes.',
    );
  if (state.connection === 'rejected')
    throw Error('Authentication failed. Check this provider’s credentials in Render.');
  if (state.connection !== 'verified')
    throw Error(
      'Couldn’t confirm the check. Review the Workflow run in Render before trying again.',
    );
  if (state.directory?.provider !== provider)
    throw Error(
      'Authentication passed, but no model list came back. Check model listing permissions.',
    );
  if (verifyModel && !state.directory.checks?.some((c) => c.model === verifyModel))
    throw Error('No test result came back. Check the Workflow version.');
  // The coordinator validates the owner and revision and reads IDs only from the verified run.
  if (publish && initial.canSwitch)
    await request({ action: 'publish-provider', provider, revision });
  return state;
}
