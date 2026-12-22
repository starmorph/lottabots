import { McpClient } from '../connections/mcp.ts';
import { ConnectionError } from '../connections/http.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import type { JsonObject } from '../../shared/contracts/validation.ts';
import type { CompiledTool, ConnectionFetch, ToolMetadata } from '../connections/types.ts';
import type { GitHubRepository } from '../../shared/contracts/github.ts';

// Only audited repository-scoped operations belong here. Global search, arbitrary
// GraphQL IDs, organization administration and workflow dispatch are not exposed.
const operations: Readonly<Record<string, 'read' | 'write'>> = {
  list_issues: 'read',
  issue_read: 'read',
  issue_write: 'write',
  add_issue_comment: 'write',
  pull_request_read: 'read',
  list_releases: 'read',
  get_latest_release: 'read',
  get_release_by_tag: 'read',
  list_tags: 'read',
  list_branches: 'read',
  actions_list: 'read',
  actions_get: 'read',
  get_job_logs: 'read',
};
const prefix = 'github_mcp_';
type Dispatch = <T>(fn: () => Promise<T>) => Promise<T>;

/** Reuses the App user token server-side; bot arguments cannot choose owner/repo. */
export class GitHubMcp {
  #client: McpClient;
  #tools = new Map<string, CompiledTool>();
  constructor(token: string, fetch: ConnectionFetch) {
    this.#client = new McpClient({
      endpoint: 'https://api.githubcopilot.com/mcp/',
      token,
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set('X-MCP-Toolsets', 'issues,pull_requests,repos,actions');
        return fetch(url, { ...init, headers });
      },
    });
  }
  async listTools(): Promise<ToolMetadata[]> {
    this.#tools.clear();
    const tools: ToolMetadata[] = [];
    for (const tool of await this.#client.listTools()) {
      const effect = operations[tool.name];
      if (!effect || !isRecord(tool.inputSchema)) continue;
      const properties = tool.inputSchema.properties;
      if (!isRecord(properties) || !isRecord(properties.owner) || !isRecord(properties.repo))
        continue;
      if (properties.owner.type !== 'string' || properties.repo.type !== 'string') continue;
      // Fail closed if upstream introduces additional repository selectors.
      if ('repositoryId' in properties || 'repository' in properties || 'query' in properties)
        continue;
      const args: JsonObject = structuredClone(tool.inputSchema);
      args.properties = Object.fromEntries(
        Object.entries(properties).filter(([key]) => key !== 'owner' && key !== 'repo'),
      );
      args.required = Array.isArray(args.required)
        ? args.required.filter((key) => key !== 'owner' && key !== 'repo')
        : [];
      args.additionalProperties = false;
      if (tool.name === 'issue_read') {
        const props = args.properties;
        if (!isRecord(props)) continue;
        props.method = { type: 'string', enum: ['get', 'get_comments', 'get_labels'] };
      }
      this.#tools.set(prefix + tool.name, tool);
      tools.push({
        name: prefix + tool.name,
        description: `Official GitHub MCP: ${tool.description} Restricted to the granted repositoryId.`,
        effect,
        inputSchema: {
          type: 'object',
          properties: {
            repositoryId: { type: 'integer', minimum: 1 },
            arguments: args,
          },
          required: ['repositoryId', 'arguments'],
          additionalProperties: false,
        },
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      });
    }
    if (!tools.length)
      throw new ConnectionError(
        'invalid_tools',
        'GitHub MCP returned no supported repository tools.',
      );
    return tools;
  }
  owns(name: string) {
    return name.startsWith(prefix);
  }
  async callTool(name: string, value: unknown, repo: GitHubRepository, dispatch: Dispatch) {
    const tool = this.#tools.get(name);
    if (!tool || !isRecord(value) || !isRecord(value.arguments))
      throw new ConnectionError('invalid_arguments', 'Unsupported GitHub MCP operation.');
    if (operations[tool.name] === 'write' && !repo.canPush)
      throw new ConnectionError('forbidden', 'Your GitHub account cannot write this repository.');
    const supplied = value.arguments;
    if ('owner' in supplied || 'repo' in supplied || 'repositoryId' in supplied)
      throw new ConnectionError('forbidden', 'Repository selection is controlled by bot grants.');
    if (
      tool.name === 'issue_read' &&
      !['get', 'get_comments', 'get_labels'].includes(String(supplied.method))
    )
      throw new ConnectionError('invalid_arguments', 'Unsupported issue read operation.');
    const [owner, repository] = repo.fullName.split('/');
    const args = { ...supplied, owner, repo: repository };
    if (!(await tool.validateInput(args)))
      throw new ConnectionError(
        'invalid_arguments',
        'GitHub MCP arguments do not match its schema.',
      );
    // Recheck task and repository authorization after discovery/lookup/validation,
    // immediately before initiating the request. Never retry uncertain writes.
    const { pending } = await dispatch(async () => {
      const pending = this.#client.callTool(tool.name, args);
      pending.catch(() => {});
      return { pending };
    });
    return pending;
  }
  close() {
    this.#tools.clear();
    this.#client.close();
  }
}
