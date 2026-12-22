import { readResponseJson } from '../http/response-body.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import type {
  AgentPlugin,
  AgentPluginCatalog,
  PluginAgent,
} from '../../shared/contracts/agent-plugins.ts';

// Catalogs are discovery data only. Never execute source commands or install a plugin
// just because it appears here. Runner compatibility and account consent are separate.
export const PLUGIN_CATALOG_SOURCES = {
  codex: {
    marketplace: 'openai-api-curated',
    url: 'https://raw.githubusercontent.com/openai/plugins/main/.agents/plugins/api_marketplace.json',
  },
  claude_code: {
    marketplace: 'claude-plugins-official',
    url: 'https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json',
  },
} as const;
const MAX_BYTES = 2_000_000;
const FRESH_MS = 15 * 60_000;
const MAX_STALE_MS = 24 * 60 * 60_000;
const ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
function text(value: unknown, max: number): string {
  return typeof value === 'string'
    ? value
        .replace(/\p{Cc}/gu, ' ')
        .slice(0, max)
        .trim()
    : '';
}
export function marketplacePlugins(agent: PluginAgent, value: unknown): AgentPlugin[] {
  const source = PLUGIN_CATALOG_SOURCES[agent];
  if (
    !isRecord(value) ||
    value.name !== source.marketplace ||
    !Array.isArray(value.plugins) ||
    value.plugins.length > 2000
  )
    throw new Error('Invalid provider marketplace');
  const seen = new Set<string>();
  return value.plugins
    .flatMap((entry: unknown): AgentPlugin[] => {
      if (
        !isRecord(entry) ||
        typeof entry.name !== 'string' ||
        !ID.test(entry.name) ||
        seen.has(entry.name)
      )
        throw new Error('Invalid provider plugin entry');
      seen.add(entry.name);
      const policy = isRecord(entry.policy) ? entry.policy : {};
      if (policy.installation !== undefined && policy.installation !== 'AVAILABLE') return [];
      if (
        agent === 'codex' &&
        policy.products !== undefined &&
        (!Array.isArray(policy.products) || !policy.products.includes('CODEX'))
      )
        return [];
      const presentation = isRecord(entry.interface) ? entry.interface : {};
      return [
        {
          id: `${entry.name}@${source.marketplace}`,
          name: entry.name,
          displayName: text(presentation.displayName, 120) || entry.name,
          description: text(entry.description, 1200),
          category: text(entry.category, 80),
          version: text(entry.version, 100) || null,
          marketplace: source.marketplace,
        },
      ];
    })
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}
export class AgentPluginCatalogs {
  #cache = new Map<PluginAgent, AgentPluginCatalog>();
  #pending = new Map<PluginAgent, Promise<AgentPluginCatalog>>();
  #retryAfter = new Map<PluginAgent, number>();
  #request: typeof fetch;
  #now: () => number;
  constructor({
    request = fetch,
    now = Date.now,
  }: { request?: typeof fetch; now?: () => number } = {}) {
    this.#request = request;
    this.#now = now;
  }
  async read(agent: PluginAgent): Promise<AgentPluginCatalog> {
    const cached = this.#cache.get(agent),
      now = this.#now();
    if (cached && now - cached.fetchedAt < FRESH_MS) return structuredClone(cached);
    if ((this.#retryAfter.get(agent) ?? 0) > now) {
      if (cached && now - cached.fetchedAt < MAX_STALE_MS)
        return { ...structuredClone(cached), stale: true };
      throw new Error('Plugin catalog temporarily unavailable. Try again shortly.');
    }
    let pending = this.#pending.get(agent);
    if (!pending) {
      pending = this.#refresh(agent);
      this.#pending.set(agent, pending);
    }
    try {
      return structuredClone(await pending);
    } finally {
      if (this.#pending.get(agent) === pending) this.#pending.delete(agent);
    }
  }
  async #refresh(agent: PluginAgent): Promise<AgentPluginCatalog> {
    const source = PLUGIN_CATALOG_SOURCES[agent];
    try {
      const response = await this.#request(source.url, {
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Provider catalog unavailable');
      }
      const plugins = marketplacePlugins(agent, await readResponseJson(response, MAX_BYTES));
      const result = {
        agent,
        sourceUrl: source.url,
        fetchedAt: this.#now(),
        stale: false,
        plugins,
      };
      this.#cache.set(agent, result);
      this.#retryAfter.delete(agent);
      return result;
    } catch {
      this.#retryAfter.set(agent, this.#now() + 60_000);
      const cached = this.#cache.get(agent);
      if (cached && this.#now() - cached.fetchedAt < MAX_STALE_MS)
        return { ...cached, stale: true };
      throw new Error('Plugin catalog temporarily unavailable. Try again shortly.');
    }
  }
}
