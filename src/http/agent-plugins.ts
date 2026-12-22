import type { IncomingMessage, ServerResponse } from 'node:http';
import { AgentPluginCatalogs } from '../agent-plugins/catalog.ts';
import { pluginAgent } from '../../shared/contracts/agent-plugins.ts';
import { json } from './primitives.ts';
import type { RouteContext } from './context.ts';

// Public metadata is shared; no account, installation or connection state lives here.
const catalogs = new AgentPluginCatalogs();
export async function agentPluginRoutes(
  context: Pick<RouteContext, 'owned'>,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  const match = /^\/api\/agent-plugins\/(codex|claude_code)\/catalog$/.exec(path);
  if (!match || req.method !== 'GET') return false;
  const agent = pluginAgent(match[1]);
  await context.owned(() => undefined);
  const catalog = await catalogs.read(agent);
  // Recheck ownership/membership after the external catalog fetch as well.
  return context.owned(() => json(res, 200, catalog));
}
