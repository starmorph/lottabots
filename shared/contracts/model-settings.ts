import { modelIntensity, type ModelIntensity } from './model-options.ts';
import { isRecord } from './validation.ts';

export const MODEL_PROVIDERS = ['openai', 'anthropic', 'openrouter', 'gemini'] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];
export type ModelSelection = { provider: ModelProvider; model: string; intensity?: ModelIntensity };
export type ModelSettings = {
  selection: ModelSelection | null;
  effective: ModelSelection;
  revision: number;
};
export const DEFAULT_MODELS: Record<ModelProvider, string> = {
  openai: 'gpt-6.1-sol',
  anthropic: 'claude-sonnet-5-5',
  openrouter: 'openai/gpt-5.2',
  gemini: 'gemini-3.8-flash',
};
export function isModelProvider(value: unknown): value is ModelProvider {
  return typeof value === 'string' && MODEL_PROVIDERS.some((provider) => provider === value);
}
export function normalizeModelSelection(input: unknown): ModelSelection {
  if (
    !isRecord(input) ||
    Object.keys(input).some((key) => !['provider', 'model', 'intensity'].includes(key)) ||
    !isModelProvider(input.provider) ||
    typeof input.model !== 'string' ||
    input.model !== input.model.trim() ||
    input.model.includes('://') ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/.test(input.model)
  )
    throw new Error(
      'Choose OpenAI, Anthropic, OpenRouter or Gemini and a valid model ID (up to 120 characters)',
    );
  if (
    input.provider === 'openrouter' &&
    (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*(:free)?$/.test(input.model) ||
      input.model.startsWith('openrouter/'))
  )
    throw new Error(
      'Use an explicit OpenRouter publisher/model ID; automatic routing and presets are not supported',
    );
  if (input.provider === 'gemini' && !/^gemini-[a-zA-Z0-9._-]{1,100}$/.test(input.model))
    throw new Error('Use a Gemini model ID');
  const intensity = modelIntensity(input.intensity, input.provider, input.model);
  return {
    provider: input.provider,
    model: input.model,
    ...(intensity === undefined ? {} : { intensity }),
  };
}
export function parseModelSettings(input: unknown): ModelSettings {
  if (
    !isRecord(input) ||
    !Number.isSafeInteger(input.revision) ||
    typeof input.revision !== 'number' ||
    input.revision < 0
  )
    throw new Error('Invalid hub model settings');
  return {
    selection: input.selection === null ? null : normalizeModelSelection(input.selection),
    effective: normalizeModelSelection(input.effective),
    revision: input.revision,
  };
}
