import { isRecord } from './validation.ts';

export type PluginAgent = 'codex' | 'claude_code';
export type AgentPlugin = {
  id: string;
  name: string;
  displayName: string;
  description: string;
  category: string;
  version: string | null;
  marketplace: string;
};
export type AgentPluginCatalog = {
  agent: PluginAgent;
  sourceUrl: string;
  fetchedAt: number;
  stale: boolean;
  plugins: AgentPlugin[];
};
export function pluginAgent(value: unknown): PluginAgent {
  if (value !== 'codex' && value !== 'claude_code') throw new Error('Unknown plugin agent');
  return value;
}
export function parseAgentPluginCatalog(value: unknown): AgentPluginCatalog {
  if (
    !isRecord(value) ||
    typeof value.sourceUrl !== 'string' ||
    !Number.isSafeInteger(value.fetchedAt) ||
    typeof value.fetchedAt !== 'number' ||
    value.fetchedAt < 0 ||
    typeof value.stale !== 'boolean' ||
    !Array.isArray(value.plugins) ||
    value.plugins.length > 2000
  )
    throw new Error('Invalid plugin catalog');
  const agent = pluginAgent(value.agent);
  const plugins = value.plugins.map((entry: unknown): AgentPlugin => {
    if (
      !isRecord(entry) ||
      !['id', 'name', 'displayName', 'description', 'category', 'marketplace'].every(
        (key) => typeof entry[key] === 'string',
      ) ||
      (entry.version !== null && typeof entry.version !== 'string')
    )
      throw new Error('Invalid plugin catalog entry');
    // Explicit fields prevent upstream configuration, commands and credentials reaching the UI.
    return {
      id: String(entry.id),
      name: String(entry.name),
      displayName: String(entry.displayName),
      description: String(entry.description),
      category: String(entry.category),
      marketplace: String(entry.marketplace),
      version: entry.version,
    };
  });
  return {
    agent,
    sourceUrl: value.sourceUrl,
    fetchedAt: value.fetchedAt,
    stale: value.stale,
    plugins,
  };
}
