import { parseExecutionProfile } from '../../shared/contracts/execution-profile.ts';
import {
  DEFAULT_MODELS,
  isModelProvider,
  normalizeModelSelection,
  type ModelProvider,
  type ModelSelection,
} from '../../shared/contracts/model-settings.ts';
import type { TaskRecord } from '../../shared/contracts/entities.ts';

/** Nonsecret deployment defaults. Credentials are resolved only on the worker. */
export function deploymentModel(env = process.env): ModelSelection {
  const provider = env.MODEL_PROVIDER || 'anthropic';
  if (!isModelProvider(provider)) throw new Error('Unsupported MODEL_PROVIDER');
  return normalizeModelSelection({
    provider,
    model: env[`${provider.toUpperCase()}_MODEL`] || DEFAULT_MODELS[provider],
  });
}
export function providerEnvironment(provider: ModelProvider, env = process.env): NodeJS.ProcessEnv {
  return {
    ...env,
    MODEL_PROVIDER: provider,
    MODEL_AUTH_MODE:
      env[`${provider.toUpperCase()}_AUTH_MODE`] ??
      ((env.MODEL_PROVIDER || 'anthropic') === provider ? env.MODEL_AUTH_MODE : undefined),
  };
}
export function taskModel(
  task: Pick<TaskRecord, 'modelConfiguration' | 'recovery'>,
): ModelSelection &
  Pick<NonNullable<TaskRecord['modelConfiguration']>, 'protocolVersion' | 'executionProfile'> {
  const saved = task.modelConfiguration ?? task.recovery?.modelConfiguration;
  if (!saved || saved.protocolVersion !== 1)
    throw new Error('Task model snapshot is unavailable; send a new task');
  return {
    ...normalizeModelSelection({
      provider: saved.provider,
      model: saved.model,
      intensity: saved.intensity,
    }),
    protocolVersion: 1,
    ...(saved.executionProfile === undefined
      ? {}
      : { executionProfile: parseExecutionProfile(saved.executionProfile) }),
  };
}
