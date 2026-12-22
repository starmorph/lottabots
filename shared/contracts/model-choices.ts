import { modelShortlist } from './model-shortlist.ts';
import { modelLabel, supportedIntensities, type ModelOption } from './model-options.ts';
import { requiresCheck } from './model-directory.ts';
import { eligibleModels, type ModelCatalog } from './model-catalog.ts';
import type { ModelProvider, ModelSelection } from './model-settings.ts';
export type ModelChoice = ModelOption & { selections: ModelSelection[] };

export function modelChoices(provider: ModelProvider, catalog: ModelCatalog): ModelChoice[] {
  const directory =
    catalog.directories?.[provider]?.ids ??
    (catalog.directory?.provider === provider ? catalog.directory.ids : undefined);
  if (catalog.mode === 'shared-v1' || requiresCheck(provider)) {
    const byId = new Map<string, ModelChoice>();
    for (const entry of eligibleModels(provider, catalog)) {
      if (entry.provider !== provider || (directory && !directory.includes(entry.model))) continue;
      const { model, label, intensity } = entry;
      const choice: ModelChoice = byId.get(model) ?? {
        model,
        label,
        description: 'Verified for shared tools',
        intensities: [],
        selections: [],
      };
      choice.selections.push({ provider, model, ...(intensity ? { intensity } : {}) });
      if (intensity) choice.intensities = [...choice.intensities, intensity];
      byId.set(model, choice);
    }
    const eligible = directory?.filter((id) => byId.has(id)) ?? [...byId.keys()];
    return modelShortlist(eligible).map((id) => byId.get(id)!);
  }
  if (provider !== 'openai' && provider !== 'anthropic') return [];
  return modelShortlist(directory ?? []).map((model) => {
    const intensities = supportedIntensities(provider, model);
    return {
      model,
      label: modelLabel({ provider, model }),
      description: '',
      intensities,
      selections: [
        { provider, model },
        ...intensities.map((intensity) => ({ provider, model, intensity })),
      ],
    };
  });
}
