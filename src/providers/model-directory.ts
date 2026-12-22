import {
  maxDirectorySize,
  publicModelId,
  type ModelDirectory,
} from '../../shared/contracts/model-directory.ts';
import { generalPurposeModel } from '../../shared/contracts/model-shortlist.ts';
import type { ModelProvider } from '../../shared/contracts/model-settings.ts';
import { record, isRecord } from '../../shared/contracts/validation.ts';
import { readResponseJson } from '../http/response-body.ts';

const endpoints = {
  openai: 'https://api.openai.com/v1/models',
  anthropic: 'https://api.anthropic.com/v1/models?limit=100',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100',
  openrouter: 'https://openrouter.ai/api/v1/models/user',
};

// Only the credential-bearing Workflow calls providers. Cursors are data, never URLs.
export async function discoverModels(
  provider: ModelProvider,
  headers: Record<string, string>,
  request: typeof fetch = fetch,
): Promise<ModelDirectory | undefined> {
  const signal = AbortSignal.timeout(10000),
    url = new URL(endpoints[provider]);
  const credentials = Object.values(headers)
    .map((value) => value.replace(/^Bearer /i, ''))
    .filter(Boolean);
  const models = new Map<string, number>(),
    cursors = new Set<string>();
  for (let page = 0; page < 6; page++) {
    const response = await request(url.toString(), {
      headers:
        provider === 'anthropic' ? { ...headers, 'anthropic-version': '2023-06-01' } : headers,
      signal,
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    const body = record(await readResponseJson(response, 4 * 1024 * 1024));
    const rows = provider === 'gemini' ? body.models : body.data;
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!isRecord(row)) continue;
      if (
        provider === 'gemini' &&
        (!Array.isArray(row.supportedGenerationMethods) ||
          !row.supportedGenerationMethods.includes('generateContent'))
      )
        continue;
      if (
        provider === 'openrouter' &&
        (!Array.isArray(row.supported_parameters) ||
          !row.supported_parameters.includes('tools') ||
          (isRecord(row.architecture) &&
            Array.isArray(row.architecture.input_modalities) &&
            !row.architecture.input_modalities.includes('image')) ||
          (isRecord(row.architecture) &&
            Array.isArray(row.architecture.output_modalities) &&
            !row.architecture.output_modalities.includes('text')))
      )
        continue;
      if (
        row.shutdown_date &&
        typeof row.shutdown_date === 'string' &&
        Date.parse(row.shutdown_date) <= Date.now()
      )
        continue;
      const id = publicModelId(
        provider,
        provider === 'gemini' && typeof row.name === 'string'
          ? row.name.replace(/^models\//, '')
          : row.id,
      );
      if (!id || !generalPurposeModel(id) || credentials.some((secret) => id.includes(secret)))
        continue;
      const created =
        typeof row.created === 'number'
          ? row.created * 1000
          : typeof row.created_at === 'string'
            ? Date.parse(row.created_at)
            : 0;
      models.set(id, Math.max(models.get(id) ?? 0, Number.isFinite(created) ? created : 0));
    }
    const cursor =
      provider === 'gemini'
        ? body.nextPageToken
        : provider === 'anthropic' && body.has_more
          ? body.last_id
          : undefined;
    if (!cursor) break;
    if (typeof cursor !== 'string' || cursor.length > 2048 || cursors.has(cursor)) return;
    cursors.add(cursor);
    url.searchParams.set(provider === 'gemini' ? 'pageToken' : 'after_id', cursor);
  }
  // Gemini typically exposes a version in the resource name, not a release date.
  const version = (id: string) => Number(/^gemini-\d/.test(id));
  const ids = [...models.keys()]
    .sort(
      (a, b) =>
        (models.get(b) ?? 0) - (models.get(a) ?? 0) ||
        (provider === 'gemini' ? version(b) - version(a) : 0) ||
        b.localeCompare(a, 'en', { numeric: true }),
    )
    .slice(0, maxDirectorySize);
  return ids.length ? { provider, ids } : undefined;
}
