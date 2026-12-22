import { modelLabel } from './model-options.ts';
import { requiresCheck, currentModelCheck } from './model-directory.ts';
import {
  parseDirectories,
  type ModelDirectories,
  parseDirectory,
  type ModelDirectory,
} from './model-directory.ts';
import { isRecord } from './validation.ts';
import { normalizeModelSelection, type ModelSelection } from './model-settings.ts';
import { parseExecutionProfile, type ExecutionProfile } from './execution-profile.ts';
export type QualifiedModel = ModelSelection & {
  label: string;
  profile: ExecutionProfile;
  qualifiedAt: string;
};
export type ModelCatalog = {
  mode: 'legacy' | 'shared-v1';
  models: QualifiedModel[];
  sharedSearchAvailable?: boolean;
  directory?: ModelDirectory;
  directories?: ModelDirectories;
};
export function parseModelCatalog(value: unknown): ModelCatalog {
  if (
    !isRecord(value) ||
    !['legacy', 'shared-v1'].includes(String(value.mode)) ||
    !Array.isArray(value.models) ||
    value.models.length > 100
  )
    throw new Error('Invalid model catalogue');
  const models = value.models.map((item: unknown): QualifiedModel => {
    if (
      !isRecord(item) ||
      typeof item.label !== 'string' ||
      !item.label ||
      item.label.length > 120 ||
      typeof item.qualifiedAt !== 'string' ||
      !Number.isFinite(Date.parse(item.qualifiedAt))
    )
      throw new Error('Invalid qualified model');
    const selection = normalizeModelSelection({
        provider: item.provider,
        model: item.model,
        intensity: item.intensity,
      }),
      profile = parseExecutionProfile(item.profile);
    if ((selection.provider === 'openrouter') !== !!profile.upstream)
      throw new Error('OpenRouter requires a qualified upstream route');
    return { ...selection, label: item.label, profile, qualifiedAt: item.qualifiedAt };
  });
  if (
    new Set(models.map((m) => `${m.provider}:${m.model}:${m.intensity ?? 'default'}`)).size !==
    models.length
  )
    throw new Error('Duplicate model catalogue selection');
  return {
    ...(value.directories === undefined
      ? {}
      : { directories: parseDirectories(value.directories) }),
    ...(value.directory === undefined ? {} : { directory: parseDirectory(value.directory) }),
    ...(value.sharedSearchAvailable === true ? { sharedSearchAvailable: true } : {}),
    mode: value.mode === 'shared-v1' ? 'shared-v1' : 'legacy',
    models,
  };
}

export function eligibleModels(
  provider: ModelSelection['provider'],
  catalog: ModelCatalog,
  now = Date.now(),
): QualifiedModel[] {
  if (catalog.mode === 'shared-v1') return catalog.models;
  if (!requiresCheck(provider)) return [];
  const directory = catalog.directories?.[provider] ?? catalog.directory;
  if (directory?.provider !== provider) return [];
  return (directory.checks ?? [])
    .filter((check) => directory.ids.includes(check.model) && currentModelCheck(check, now))
    .map(({ model, qualifiedAt, qualificationId, upstream }) => ({
      provider,
      model,
      label: modelLabel({ provider, model }),
      qualifiedAt,
      profile: {
        version: 1,
        tools: 'shared-v1',
        adapterVersion: 1,
        coding: 'builtin-v1',
        search: 'brave-v1',
        qualificationId,
        ...(upstream ? { upstream } : {}),
      },
    }));
}
