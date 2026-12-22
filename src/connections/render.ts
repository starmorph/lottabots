import { isRecord } from '../../shared/contracts/validation.ts';
import { ConnectionError } from './http.ts';
import type { ConnectorClient, ToolMetadata } from './types.ts';

/** Never use Render's session-wide workspace fallback on a shared connection.
 * Provider authorization and per-bot tool grants still apply at execution time.
 */
export class RenderMcpClient implements ConnectorClient {
  #client: ConnectorClient;
  #tools = new Set<string>();
  constructor(client: ConnectorClient) {
    this.#client = client;
  }
  async listTools(): Promise<ToolMetadata[]> {
    const tools: ToolMetadata[] = [];
    for (const tool of await this.#client.listTools()) {
      if (tool.name === 'select_workspace' || tool.name === 'get_selected_workspace') continue;
      if (tool.name === 'list_workspaces') {
        tools.push(tool);
        continue;
      }
      const schema = tool.inputSchema;
      // Older server revisions with only session selection are incompatible.
      if (
        !isRecord(schema) ||
        !isRecord(schema.properties) ||
        !isRecord(schema.properties.workspaceId)
      )
        continue;
      const required = Array.isArray(schema.required)
        ? schema.required.filter((v): v is string => typeof v === 'string')
        : [];
      tools.push({
        ...tool,
        inputSchema: {
          ...schema,
          properties: {
            ...schema.properties,
            workspaceId: {
              ...schema.properties.workspaceId,
              type: 'string',
              pattern: '^tea-[a-z0-9]{20}$',
            },
          },
          required: [...new Set([...required, 'workspaceId'])],
        },
      });
    }
    if (!tools.some((tool) => tool.name !== 'list_workspaces'))
      throw new ConnectionError(
        'unsupported_transport',
        'Render MCP must support an explicit workspaceId on resource tools. Session workspace fallback is not used.',
      );
    this.#tools = new Set(tools.map((tool) => tool.name));
    return tools;
  }
  callTool(name: string, args: unknown) {
    if (!this.#tools.has(name))
      throw new ConnectionError('forbidden', 'This Render tool is unavailable.');
    if (
      name !== 'list_workspaces' &&
      (!isRecord(args) ||
        typeof args.workspaceId !== 'string' ||
        !/^tea-[a-z0-9]{20}$/.test(args.workspaceId))
    )
      throw new ConnectionError(
        'invalid_arguments',
        'Choose an explicit Render workspaceId for this call.',
      );
    return this.#client.callTool(name, args);
  }
  close() {
    this.#tools.clear();
    this.#client.close?.();
  }
}
