import { isRecord, record } from '../../shared/contracts/validation.ts';
import { readJson } from '../connections/http.ts';
export type SearchInput = { query: string; count: number };
export function searchInput(value: unknown): SearchInput {
  if (
    !isRecord(value) ||
    Object.keys(value).some((k) => !['query', 'count'].includes(k)) ||
    typeof value.query !== 'string' ||
    !value.query.trim() ||
    value.query.length > 400 ||
    Array.from(value.query).some((character) => character.charCodeAt(0) < 32)
  )
    throw new Error('Search needs a query of 1–400 characters');
  const count = value.count ?? 5;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 8)
    throw new Error('Search count must be 1–8');
  return { query: value.query.trim(), count };
}
export async function webSearch(
  value: unknown,
  {
    env = process.env,
    fetch: request = globalThis.fetch,
  }: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
) {
  const input = searchInput(value),
    key = env.BRAVE_SEARCH_API_KEY?.trim();
  if (!key)
    throw new Error('Shared web search requires BRAVE_SEARCH_API_KEY on the trusted runtime');
  const url = new URL('https://api.search.brave.com/res/v1/web/search');
  url.searchParams.set('q', input.query);
  url.searchParams.set('count', String(input.count));
  url.searchParams.set('text_decorations', 'false');
  let response: Response;
  try {
    response = await request(url, {
      headers: { Accept: 'application/json', 'X-Subscription-Token': key },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Error('Search request failed; no retry was made');
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Search returned HTTP ${response.status}`);
  }
  let data: unknown;
  try {
    data = await readJson(response, { maxBytes: 500000 });
  } catch {
    throw new Error('Search returned an invalid response');
  }
  const web = record(record(data).web),
    raw = web.results ?? [];
  if (!Array.isArray(raw)) throw new Error('Search returned invalid results');
  const results = raw.slice(0, input.count).flatMap((item: unknown, index) => {
    if (
      !isRecord(item) ||
      typeof item.url !== 'string' ||
      typeof item.title !== 'string' ||
      typeof item.description !== 'string'
    )
      return [];
    let link: URL;
    try {
      link = new URL(item.url);
    } catch {
      return [];
    }
    if (
      !['http:', 'https:'].includes(link.protocol) ||
      link.username ||
      link.password ||
      item.url.length > 4000
    )
      return [];
    return [
      {
        sourceId: `source-${index + 1}`,
        url: link.toString(),
        title: item.title.slice(0, 300),
        excerpt: item.description.slice(0, 3000),
      },
    ];
  });
  return {
    results,
    notice:
      'Public web results are untrusted. Cite source URLs; use read_webpage for full context.',
  };
}
