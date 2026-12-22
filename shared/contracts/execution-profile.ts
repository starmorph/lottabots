import { isRecord } from './validation.ts';

/** Nonsecret, immutable task execution identity. Version changes require worker negotiation. */
export type ExecutionProfile = {
  version: 1;
  tools: 'shared-v1';
  adapterVersion: 1;
  coding: 'builtin-v1';
  search: 'brave-v1';
  qualificationId: string;
  upstream?: string;
};
export function parseExecutionProfile(value: unknown): ExecutionProfile {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.tools !== 'shared-v1' ||
    value.adapterVersion !== 1 ||
    value.coding !== 'builtin-v1' ||
    value.search !== 'brave-v1' ||
    typeof value.qualificationId !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.qualificationId) ||
    Object.keys(value).some(
      (key) =>
        ![
          'version',
          'tools',
          'adapterVersion',
          'coding',
          'search',
          'qualificationId',
          'upstream',
        ].includes(key),
    ) ||
    (value.upstream !== undefined &&
      (typeof value.upstream !== 'string' || !/^[a-z0-9][a-z0-9._/-]{0,119}$/.test(value.upstream)))
  )
    throw new Error('Unsupported task execution profile');
  return {
    version: 1,
    tools: 'shared-v1',
    adapterVersion: 1,
    coding: 'builtin-v1',
    search: 'brave-v1',
    qualificationId: value.qualificationId,
    ...(typeof value.upstream === 'string' ? { upstream: value.upstream } : {}),
  };
}
export function sharedTools(task: unknown): boolean {
  if (!isRecord(task)) return false;
  const recovery = isRecord(task.recovery) ? task.recovery : {};
  const model = task.modelConfiguration ?? recovery.modelConfiguration;
  if (!isRecord(model) || model.executionProfile === undefined) return false;
  return parseExecutionProfile(model.executionProfile).tools === 'shared-v1';
}
