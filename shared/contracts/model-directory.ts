import { isModelProvider, normalizeModelSelection, type ModelProvider } from './model-settings.ts';
import { isRecord, record } from './validation.ts';

export const modelCheckLifetime = 30 * 86400000;
export function currentModelCheck(check: ModelCheck, now = Date.now()) {
  const age = now - Date.parse(check.qualifiedAt);
  return age >= 0 && age <= modelCheckLifetime;
}
export type ModelCheck = {
  model: string;
  qualifiedAt: string;
  qualificationId: string;
  upstream?: string;
};
export type ModelDirectory = { provider: ModelProvider; ids: string[]; checks?: ModelCheck[] };
export function requiresCheck(provider: unknown): provider is 'gemini' | 'openrouter' {
  return provider === 'gemini' || provider === 'openrouter';
}
function parseChecks(value: unknown, provider: ModelProvider, ids: unknown[]): ModelCheck[] {
  if (!requiresCheck(provider) || !Array.isArray(value) || value.length > ids.length)
    throw Error('Invalid model checks');
  const seen = new Set<string>();
  return value.map((item: unknown) => {
    const { model, qualifiedAt, qualificationId, upstream } = record(item);
    if (
      typeof model !== 'string' ||
      !ids.includes(model) ||
      seen.has(model) ||
      typeof qualifiedAt !== 'string' ||
      !Number.isFinite(Date.parse(qualifiedAt)) ||
      typeof qualificationId !== 'string' ||
      !/^[a-f0-9]{64}$/.test(qualificationId) ||
      (provider === 'openrouter'
        ? typeof upstream !== 'string' || !/^[a-z0-9][a-z0-9._/-]{0,119}$/.test(upstream)
        : upstream !== undefined)
    )
      throw Error('Invalid model check');
    seen.add(model);
    return {
      model,
      qualifiedAt,
      qualificationId,
      ...(typeof upstream === 'string' ? { upstream } : {}),
    };
  });
}

export const maxDirectorySize = 512;

// Never expose private fine-tune names, arbitrary aliases, routing presets or credential-like IDs.
export function publicModelId(provider: ModelProvider, value: unknown): string | undefined {
  if (typeof value !== 'string' || /(?:^|\/)(?:sk-|rnd-|rbk_|AIza|Bearer|eyJ)/i.test(value)) return;
  if (provider === 'openai' && !/^(?:gpt-|o\d)/.test(value)) return;
  if (provider === 'anthropic' && !value.startsWith('claude-')) return;
  if (
    /(?:^|[-/.])(?:realtime|audio|tts|transcribe|image|embedding|moderation|search-preview|deep-research|live|vision-preview)(?:[-/.]|$)/i.test(
      value,
    )
  )
    return;
  try {
    return normalizeModelSelection({ provider, model: value }).model;
  } catch {
    return;
  }
}

export function parseDirectory(raw: unknown): ModelDirectory {
  const { provider, ids, checks } = record(raw);
  if (
    !isModelProvider(provider) ||
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > maxDirectorySize ||
    new Set(ids).size !== ids.length
  )
    throw Error('Invalid provider model list');
  return {
    provider,
    ...(checks === undefined ? {} : { checks: parseChecks(checks, provider, ids) }),
    ids: ids.map((value: unknown) => {
      const id = publicModelId(provider, value);
      if (!id) throw Error('Invalid provider model');
      return id;
    }),
  };
}

export type ModelDirectories = Partial<Record<ModelProvider, ModelDirectory>>;
export function parseDirectories(raw: unknown): ModelDirectories {
  if (!isRecord(raw)) throw Error('Invalid provider directories');
  const directories: ModelDirectories = {};
  for (const [key, value] of Object.entries(raw)) {
    const directory = parseDirectory(value);
    if (key !== directory.provider) throw Error('Mismatched provider directory');
    directories[directory.provider] = directory;
  }
  return directories;
}
