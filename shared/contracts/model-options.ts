import type { ModelProvider, ModelSelection } from './model-settings.ts';

export const MODEL_INTENSITIES = ['low', 'medium', 'high'] as const;
export type ModelIntensity = (typeof MODEL_INTENSITIES)[number];
export const INTENSITY_LABELS: Record<ModelIntensity, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
};
export type ModelOption = {
  model: string;
  label: string;
  description: string;
  intensities: readonly ModelIntensity[];
};
// Historical task snapshots must keep their original reasoning settings. Discovery
// does not prove that the adapter supports reasoning controls on a new model.
const reasoningIds: Record<ModelProvider, ReadonlySet<string>> = {
  openai: new Set(['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna']),
  anthropic: new Set([
    'claude-sonnet-5-5',
    'claude-opus-5-5',
    'claude-haiku-5-5',
    'claude-sonnet-4-6',
  ]),
  openrouter: new Set([
    'openai/gpt-5.2',
    'anthropic/claude-sonnet-4.6',
    'google/gemini-3.1-pro-preview',
  ]),
  gemini: new Set(['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash']),
};
export function supportedIntensities(
  provider: ModelProvider,
  model: string,
): readonly ModelIntensity[] {
  return reasoningIds[provider].has(model) ? MODEL_INTENSITIES : [];
}
export function modelLabel({ model }: Pick<ModelSelection, 'provider' | 'model'>) {
  return model;
}
export function modelIntensity(
  value: unknown,
  provider: ModelProvider,
  model: string,
): ModelIntensity | undefined {
  if (value === undefined) return undefined;
  const supported = supportedIntensities(provider, model);
  if (typeof value !== 'string' || !supported?.some((level) => level === value))
    throw new Error('This model does not support the selected intensity');
  return supported.find((level) => level === value);
}
