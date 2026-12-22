import { isRecord, isJsonValue } from '../../shared/contracts/validation.ts';
import type { ConnectorClient, ToolMetadata } from '../connections/types.ts';
import { ConnectionError } from '../connections/http.ts';

/** A trusted transport to the real Codex App Server, never an agent-authored command. */
export interface CodexMcpTransport {
  isAlive?(): boolean;
  request(method: string, params: unknown): Promise<unknown>;
  forwardCallback(url: string): Promise<void>;
  loginCompleted(): Promise<boolean>;
  close(): void;
}

const invalid = () =>
  new ConnectionError('invalid_response', 'Codex returned an invalid Figma response.');
const SKILL_TOOL = 'read_figma_skill';
const skillTool: ToolMetadata = {
  name: SKILL_TOOL,
  description:
    'Read official Figma skill guidance before creating files or using use_figma. Supply its skill://figma/.../SKILL.md or referenced resource URI.',
  effect: 'read',
  inputSchema: {
    type: 'object',
    properties: { uri: { type: 'string', maxLength: 512 } },
    required: ['uri'],
    additionalProperties: false,
  },
};

/** Existing ConnectionService grants and receipt fences remain the only dispatch entry point. */
export class CodexFigmaClient implements ConnectorClient {
  #transport: CodexMcpTransport;
  #threadId: string;
  #closed = false;
  constructor(transport: CodexMcpTransport, threadId: string) {
    this.#transport = transport;
    this.#threadId = threadId;
  }
  static async open(transport: CodexMcpTransport) {
    const response = await transport.request('thread/start', {
      ephemeral: true,
      modelProvider: 'connector',
      approvalPolicy: 'never',
      sandbox: 'read-only',
    });
    if (!isRecord(response) || !isRecord(response.thread) || typeof response.thread.id !== 'string')
      throw invalid();
    return new CodexFigmaClient(transport, response.thread.id);
  }
  async listTools(): Promise<ToolMetadata[]> {
    this.#assert();
    const response = await this.#transport.request('mcpServerStatus/list', {
      threadId: this.#threadId,
      detail: 'toolsAndAuthOnly',
    });
    if (!isRecord(response) || !Array.isArray(response.data)) throw invalid();
    const server: unknown = response.data.find(
      (entry: unknown) => isRecord(entry) && entry.name === 'figma',
    );
    if (!isRecord(server) || server.authStatus !== 'oAuth' || !isRecord(server.tools))
      throw invalid();
    const entries = Object.entries(server.tools);
    if (entries.length > 199) throw invalid();
    const tools = entries.map(([name, value]): ToolMetadata => {
      if (
        !/^[a-zA-Z0-9_-]{1,128}$/.test(name) ||
        name === SKILL_TOOL ||
        !isRecord(value) ||
        !isRecord(value.inputSchema) ||
        !isJsonValue(value.inputSchema)
      )
        throw invalid();
      const annotations = isRecord(value.annotations) ? value.annotations : {};
      return {
        name,
        description:
          typeof value.description === 'string' ? value.description.slice(0, 4000) : name,
        inputSchema: value.inputSchema,
        // use_figma can execute arbitrary canvas mutations even when the requested script reads.
        effect: name !== 'use_figma' && annotations.readOnlyHint === true ? 'read' : 'write',
      };
    });
    this.#assert();
    return [...tools, skillTool];
  }
  async callTool(name: string, args: unknown): Promise<unknown> {
    this.#assert();
    if (name !== SKILL_TOOL)
      return this.#transport.request('mcpServer/tool/call', {
        threadId: this.#threadId,
        server: 'figma',
        tool: name,
        arguments: args,
      });
    if (
      !isRecord(args) ||
      typeof args.uri !== 'string' ||
      args.uri.length > 512 ||
      !/^skill:\/\/figma\/[a-zA-Z0-9_./-]+$/.test(args.uri) ||
      args.uri.split('/').includes('..')
    )
      throw invalid();
    const response = await this.#transport.request('mcpServer/resource/read', {
      threadId: this.#threadId,
      server: 'figma',
      uri: args.uri,
    });
    if (!isRecord(response) || !Array.isArray(response.contents)) throw invalid();
    const content = response.contents.map((entry: unknown) => {
      if (!isRecord(entry) || typeof entry.text !== 'string') throw invalid();
      return { type: 'text', text: entry.text };
    });
    return { content, isError: false };
  }
  #assert() {
    if (!this.isAlive())
      throw new ConnectionError('reconnect_required', 'Reconnect Figma before using its tools.');
  }
  isAlive() {
    return !this.#closed && (this.#transport.isAlive?.() ?? true);
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#transport.close();
  }
}
