import { GIT_ROUTE } from '../github/capability.ts';

/** Shared by the public gateway and owner forwarding so neither truncates setup. */
export function upstreamTimeout(url: string) {
  const path = url.split('?')[0].replace(/^\/workspaces\/ws_[a-f0-9-]{36}/, '');
  // OAuth exchange, MCP initialization and tool discovery are sequential remote
  // requests plus isolated schema validation. A single remote request can use
  // the ordinary 30-second proxy budget on its own.
  const connectionSetup = /^\/api\/connections\/(?:callback|[a-f0-9-]+\/(?:connect|check))$/.test(
    path,
  );
  return GIT_ROUTE.test(path) ||
    connectionSetup ||
    /^\/api\/bots\/[a-z0-9-]+\/drive-files$/.test(path)
    ? 120_000
    : 30_000;
}
