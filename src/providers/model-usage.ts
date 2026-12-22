import { isModelProvider } from '../../shared/contracts/model-settings.ts';
import { isRecord, record } from '../../shared/contracts/validation.ts';
import type { UsageReport } from '../../shared/contracts/model.ts';
import { fromSpecTokenUsage } from '@tanstack/ai';
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** Numeric allowlist only: provider details may contain sensitive metadata. */
export function modelUsage(
  input: unknown,
  { provider, model, leftover }: { provider?: string; model?: string; leftover?: unknown } = {},
): UsageReport {
  const unknown = { provider, model, known: false };
  let usage: unknown = input;
  if (Array.isArray(usage)) {
    if (
      !usage.length ||
      usage.some(
        (item: unknown) =>
          !isRecord(item) ||
          !['inputTokens', 'outputTokens', 'totalTokens'].every((key) => count(item[key])),
      )
    )
      return unknown;
    usage = fromSpecTokenUsage(
      usage as NonNullable<Parameters<typeof fromSpecTokenUsage>[0]>,
      record(leftover),
    );
  }
  const value = record(usage);
  if (!count(value.promptTokens) || !count(value.completionTokens) || !count(value.totalTokens))
    return unknown;
  const result: UsageReport = {
    provider,
    model,
    known: true,
    inputTokens: value.promptTokens,
    outputTokens: value.completionTokens,
    totalTokens: value.totalTokens,
  };
  for (const [name, detail] of [
    ['cachedInputTokens', record(value.promptTokensDetails).cachedTokens],
    ['cacheWriteInputTokens', record(value.promptTokensDetails).cacheWriteTokens],
    ['reasoningTokens', record(value.completionTokensDetails).reasoningTokens],
  ] as const) {
    if (detail !== undefined) {
      if (!count(detail)) return unknown;
      result[name] = detail;
    }
  }
  return result;
}

/** Validate the small usage DTO received from the fenced trusted worker. */
export function usageReport(input: unknown): UsageReport {
  const value = record(input);
  if (
    typeof value.provider !== 'string' ||
    !isModelProvider(value.provider) ||
    typeof value.model !== 'string' ||
    !value.model ||
    value.model.length > 120 ||
    !/^[a-zA-Z0-9._:/-]+$/.test(value.model) ||
    typeof value.known !== 'boolean'
  )
    throw new Error('Invalid model usage report');
  const result: UsageReport = { provider: value.provider, model: value.model, known: value.known };
  if (value.known) {
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens'] as const) {
      if (!count(value[key])) throw new Error('Invalid model usage counts');
      result[key] = value[key];
    }
    for (const key of ['cachedInputTokens', 'cacheWriteInputTokens', 'reasoningTokens'] as const)
      if (value[key] !== undefined) {
        if (!count(value[key])) throw new Error('Invalid model usage counts');
        result[key] = value[key];
      }
  }
  return result;
}
