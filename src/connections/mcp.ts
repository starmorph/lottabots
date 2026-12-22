import { CONNECTOR_REQUEST_TIMEOUT_MS } from './limits.ts';
import { metadataText } from './metadata-text.ts';
import { record } from '../../shared/contracts/validation.ts';
import type { JsonValue } from '../../shared/contracts/validation.ts';
import type { CompiledTool, ConnectionFetch } from './types.ts';
import { ConnectionError, guardedFetch, publicEndpoint, readJson } from './http.ts';
import { validateSchema, validateValue } from './schema.ts';

export async function compileTool(value: unknown): Promise<CompiledTool> {
  const tool = record(value);
  if (
    !tool ||
    typeof tool.name !== 'string' ||
    !/^[\w.-]{1,128}$/.test(tool.name) ||
    record(tool.inputSchema).type !== 'object' ||
    JSON.stringify(tool).length > 100_000
  )
    throw new ConnectionError(
      'invalid_tools',
      'The server returned an unsupported tool definition.',
    );
  await validateSchema(tool.inputSchema);
  if (tool.outputSchema) await validateSchema(tool.outputSchema);
  return {
    name: tool.name,
    description: metadataText(tool.description || tool.name, 4000),
    inputSchema: tool.inputSchema as JsonValue,
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema as JsonValue } : {}),
    effect: record(tool.annotations).readOnlyHint === true ? 'read' : 'write',
    validateInput: (value: unknown) => validateValue(tool.inputSchema, value),
    validateOutput: tool.outputSchema
      ? (value: unknown) => validateValue(tool.outputSchema, value)
      : undefined,
  };
}

// Bounded Streamable HTTP client. No automatic tool retries, reconnections,
// sampling, elicitation, subprocesses, or server-initiated tool execution.
export class McpClient {
  #session: string | undefined;
  #sequence = 0;
  #version = '2025-11-25';
  #ready = false;
  declare endpoint: string;
  declare token: string | undefined;
  declare fetch: ConnectionFetch;
  constructor({
    endpoint,
    token,
    fetch = guardedFetch,
  }: {
    endpoint: string;
    token?: string;
    fetch?: ConnectionFetch;
  }) {
    this.endpoint = publicEndpoint(endpoint);
    this.token = token;
    this.fetch = fetch;
  }
  async request(method: string, params: unknown = {}, notification = false): Promise<unknown> {
    return this.#request(method, params, notification);
  }
  async #request(method: string, params: unknown, notification: boolean): Promise<unknown> {
    const id = notification ? undefined : ++this.#sequence;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (this.#session) headers['Mcp-Session-Id'] = this.#session;
    if (this.#ready) headers['MCP-Protocol-Version'] = this.#version;
    let response;
    try {
      response = await this.fetch(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', ...(id ? { id } : {}), method, params }),
        redirect: 'error',
        signal: AbortSignal.timeout(CONNECTOR_REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new ConnectionError(
        'outcome_unknown',
        'The MCP request could not be confirmed. It was not retried.',
      );
    }
    if ([401, 403].includes(response.status)) {
      await response.body?.cancel();
      throw new ConnectionError(
        'reconnect_required',
        'Reconnect or review permissions for this service.',
        { httpStatus: response.status },
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      const stage =
        method === 'initialize'
          ? 'initialization'
          : method === 'notifications/initialized'
            ? 'initialization notification'
            : method === 'tools/list'
              ? 'tool discovery'
              : 'tool request';
      throw new ConnectionError(
        'outcome_unknown',
        `The MCP service rejected ${stage} (HTTP ${response.status}). It was not retried.`,
      );
    }
    const session = response.headers.get('mcp-session-id');
    if (session) {
      if (!/^[\x21-\x7e]{1,256}$/.test(session))
        throw new ConnectionError('invalid_response', 'Invalid MCP session.');
      this.#session = session;
    }
    if (notification) {
      await response.body?.cancel();
      return;
    }
    const type = response.headers.get('content-type') || '';
    let raw: unknown;
    if (type.includes('text/event-stream')) raw = await this.#readEvent(response, id);
    else if (type.includes('application/json')) raw = await readJson(response);
    else {
      await response.body?.cancel();
      throw new ConnectionError('invalid_response', 'Unsupported MCP response format.');
    }
    const message = record(raw);
    if (
      message.jsonrpc !== '2.0' ||
      message.id !== id ||
      (!Object.hasOwn(message, 'result') && !message.error)
    )
      throw new ConnectionError('invalid_response', 'Invalid MCP response.');
    if (message.error)
      throw new ConnectionError('tool_error', 'The MCP server reported a tool error.', {
        httpStatus: response.status,
      });
    return message.result;
  }
  async #readEvent(response: Response, id: number | undefined) {
    if (!response.body) throw new ConnectionError('invalid_response', 'Empty MCP response.');
    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let buffer = '',
      total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > 1_000_000) throw new Error('size');
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
        let split;
        while ((split = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          const data = block
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trimStart())
            .join('\n');
          if (!data) continue;
          const message = record(JSON.parse(data) as unknown);
          if (message.id === id && (Object.hasOwn(message, 'result') || message.error))
            return message;
          if (message.method && Object.hasOwn(message, 'id'))
            throw new Error('server request unsupported');
        }
      }
      throw new Error('incomplete');
    } catch {
      throw new ConnectionError(
        'outcome_unknown',
        'The MCP response was incomplete or unsupported. The request was not retried.',
      );
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  async initialize() {
    if (this.#ready) return;
    const result = record(
      await this.request('initialize', {
        protocolVersion: this.#version,
        capabilities: {},
        clientInfo: { name: 'lottabots', version: '0.1.0' },
      }),
    );
    if (
      typeof result.protocolVersion !== 'string' ||
      !['2025-11-25', '2025-06-18', '2025-03-26'].includes(result?.protocolVersion) ||
      !record(result.capabilities).tools
    )
      throw new ConnectionError(
        'unsupported_transport',
        'This server does not support the available MCP tool protocol.',
      );
    this.#version = result.protocolVersion;
    this.#ready = true;
    await this.request('notifications/initialized', {}, true);
  }
  async listTools() {
    await this.initialize();
    const tools: CompiledTool[] = [],
      cursors = new Set<string | undefined>();
    let cursor: string | undefined;
    do {
      const result = record(await this.request('tools/list', cursor ? { cursor } : {}));
      if (!Array.isArray(result?.tools))
        throw new ConnectionError('invalid_tools', 'The service returned an invalid tool list.');
      for (const tool of result.tools) tools.push(await compileTool(tool));
      if (tools.length > 200 || new Set(tools.map((t) => t.name)).size !== tools.length)
        throw new ConnectionError('invalid_tools', 'Too many or duplicate connector tools.');
      const next = result.nextCursor;
      if (next && (typeof next !== 'string' || cursors.has(next) || cursors.size >= 10))
        throw new ConnectionError('invalid_tools', 'Invalid tool pagination.');
      cursor = typeof next === 'string' ? next : undefined;
      cursors.add(cursor);
    } while (cursor);
    return tools;
  }
  callTool(name: string, args: unknown) {
    if (!this.#ready)
      throw new ConnectionError(
        'reconnect_required',
        'Check the MCP connection before using tools.',
      );
    return this.request('tools/call', { name, arguments: args });
  }
  close() {
    this.token = undefined;
    this.#session = undefined;
    this.#ready = false;
  }
}
