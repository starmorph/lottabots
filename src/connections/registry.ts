import { GitHubClient } from '../github/client.ts';
import { NotionClient } from './notion.ts';
import { NOTION_DEFINITION, NOTION_ENDPOINT } from './notion-tools.ts';
import { metadataText } from './metadata-text.ts';
import { record } from '../../shared/contracts/validation.ts';
import type { PluginManifest, AdapterFactory } from './types.ts';
import { ConnectionError, publicEndpoint } from './http.ts';
import { OFFICIAL_CONNECTORS } from './providers.ts';

const id = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value);
export function validateManifest(value: unknown): PluginManifest {
  const input = record(value);
  if (
    !input ||
    !id(input.id) ||
    typeof input.name !== 'string' ||
    input.name.length > 100 ||
    typeof input.version !== 'string' ||
    !Array.isArray(input.connections) ||
    input.connections.length > 20
  )
    throw new ConnectionError('invalid_plugin', 'Invalid plugin manifest.');
  // Explicit projection: packages are data, never host scripts or credentials.
  if (input.skills && !Array.isArray(input.skills))
    throw new ConnectionError('invalid_plugin', 'Invalid plugin skills.');
  const connections = input.connections.map((value: unknown) => {
    const c = record(value);
    if (
      !id(c.id) ||
      (c.transport !== 'mcp' && c.transport !== 'api') ||
      !Array.isArray(c.authProfiles) ||
      !c.authProfiles.length ||
      c.authProfiles.some(
        (a: unknown) =>
          typeof a !== 'string' ||
          (!['none', 'oauth', 'federation'].includes(a) &&
            !(
              a === 'api-key' &&
              ((input.id === 'render' &&
                c.id === 'render-api-key' &&
                c.transport === 'mcp' &&
                c.endpoint === 'https://mcp.render.com/mcp') ||
                (input.id === 'notion' &&
                  c.id === NOTION_DEFINITION &&
                  c.transport === 'api' &&
                  c.adapter === NOTION_DEFINITION &&
                  c.endpoint === NOTION_ENDPOINT))
            )),
      )
    )
      throw new ConnectionError(
        'unsupported_auth',
        'Plugin transport or authentication is unsupported.',
      );
    if (c.scopes && !Array.isArray(c.scopes))
      throw new ConnectionError('invalid_plugin', 'Invalid connection scopes.');
    if (c.transport === 'api' && !id(c.adapter))
      throw new ConnectionError(
        'invalid_plugin',
        'Backend API adapters must be registered by the application.',
      );
    return {
      id: c.id,
      name: metadataText(c.name || c.id, 100),
      transport: c.transport as 'mcp' | 'api',
      ...(c.endpoint ? { endpoint: publicEndpoint(c.endpoint) } : {}),
      ...(c.adapter ? { adapter: metadataText(c.adapter, 64) } : {}),
      authProfiles: [...new Set(c.authProfiles as string[])],
      scopes: (Array.isArray(c.scopes) ? c.scopes : [])
        .map(String)
        .filter((s) => s !== 'offline_access')
        .slice(0, 30),
    };
  });
  if (new Set(connections.map((c) => c.id)).size !== connections.length)
    throw new ConnectionError('invalid_plugin', 'Duplicate connection definition.');
  return Object.freeze({
    id: input.id,
    name: input.name,
    version: input.version,
    description: metadataText(input.description || '', 1000),
    connections,
    skills: (Array.isArray(input.skills) ? input.skills : []).map((value: unknown) => {
      const s = record(value);
      return { name: metadataText(s.name, 100), source: metadataText(s.source, 500) };
    }),
  });
}

export const bundledPlugins = [
  ...OFFICIAL_CONNECTORS.map(validateManifest),
  validateManifest({
    id: 'custom-mcp',
    name: 'Custom MCP',
    version: '1.0.0',
    description:
      'Connect a trusted public HTTPS MCP server. Supports public tools or browser-based OAuth without saved tokens.',
    connections: [
      {
        id: 'custom',
        name: 'Custom MCP server',
        transport: 'mcp',
        authProfiles: ['none', 'oauth'],
      },
    ],
  }),
];

export class PluginRegistry {
  #plugins = new Map<string, PluginManifest>();
  #adapters = new Map<string, AdapterFactory>();
  constructor(plugins = bundledPlugins) {
    for (const p of plugins) this.register(p);
    this.registerAdapter('github-app', (input) => new GitHubClient(input));
    this.registerAdapter(NOTION_DEFINITION, (input) => new NotionClient(input));
  }
  register(manifest: unknown) {
    const p = validateManifest(manifest);
    if (this.#plugins.has(p.id))
      throw new ConnectionError('invalid_plugin', 'Plugin already registered.');
    this.#plugins.set(p.id, p);
  }
  list() {
    return structuredClone([...this.#plugins.values()]);
  }
  get(id: string) {
    const p = this.#plugins.get(id);
    if (!p) throw new ConnectionError('not_found', 'Plugin not found.');
    return structuredClone(p);
  }
  definition(pluginId: string, definitionId: string) {
    const d = this.get(pluginId).connections.find((d) => d.id === definitionId);
    if (!d) throw new ConnectionError('not_found', 'Connection definition not found.');
    return d;
  }
  registerAdapter(id: string, factory: AdapterFactory) {
    if (typeof factory !== 'function' || this.#adapters.has(id))
      throw new ConnectionError('invalid_plugin', 'Invalid backend adapter.');
    this.#adapters.set(id, factory);
  }
  adapter(id: string) {
    const factory = this.#adapters.get(id);
    if (!factory)
      throw new ConnectionError(
        'unsupported_transport',
        'This backend API adapter is not installed.',
      );
    return factory;
  }
}
