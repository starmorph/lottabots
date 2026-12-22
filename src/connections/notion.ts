import { CONNECTOR_REQUEST_TIMEOUT_MS } from './limits.ts';
import { isRecord, record } from '../../shared/contracts/validation.ts';
import { ConnectionError, readJson } from './http.ts';
import { NOTION_ENDPOINT, NOTION_OPERATIONS } from './notion-tools.ts';
import { validateValue } from './schema.ts';
import { safeTool } from './tool-results.ts';
import type { ConnectionFetch, ConnectorClient } from './types.ts';

const NOTION_MAX_RESPONSE_BYTES = 400_000;

/** Integration-owned REST access. Never accepts user OAuth/PAT identity or follows redirects. */
export class NotionClient implements ConnectorClient {
  #token: string | undefined;
  #fetch: ConnectionFetch;
  constructor({
    endpoint,
    accessToken,
    fetch,
  }: {
    endpoint: string;
    accessToken?: string;
    fetch: ConnectionFetch;
  }) {
    if (endpoint !== NOTION_ENDPOINT)
      throw new ConnectionError(
        'invalid_endpoint',
        'Notion tokens can only be used with the official Notion API.',
      );
    this.#token = accessToken;
    this.#fetch = fetch;
  }
  async #request(path: string, method: string, body?: unknown) {
    if (!this.#token)
      throw new ConnectionError('reconnect_required', 'Reconnect the Notion integration.');
    let response: Response;
    try {
      response = await this.#fetch(new URL(path, NOTION_ENDPOINT).href, {
        method,
        headers: {
          Authorization: `Bearer ${this.#token}`,
          'Notion-Version': '2026-03-11',
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(CONNECTOR_REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new ConnectionError(
        'outcome_unknown',
        'The Notion request could not be confirmed. It was not retried.',
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      // Never echo provider errors: they may contain request content or credentials.
      throw new ConnectionError(
        [401, 403].includes(response.status) ? 'reconnect_required' : 'tool_error',
        `Notion rejected the request (HTTP ${response.status}). Check the integration token, capabilities and shared pages. It was not retried.`,
        { httpStatus: response.status },
      );
    }
    // Notion answered; any failure from here on carries its status so a read can
    // report it to the agent instead of stopping the task.
    const answered = { httpStatus: response.status };
    let result: unknown;
    try {
      result = await readJson(response, { maxBytes: NOTION_MAX_RESPONSE_BYTES });
    } catch (error) {
      if (error instanceof ConnectionError && error.code === 'response_too_large')
        throw new ConnectionError(
          'response_too_large',
          `Notion's response was larger than ${NOTION_MAX_RESPONSE_BYTES / 1000} KB. Request less at once: set page_size (for example 10) and follow next_cursor.`,
          answered,
        );
      throw new ConnectionError(
        'invalid_response',
        'Notion returned a response that could not be read.',
        answered,
      );
    }
    if (!isRecord(result) || typeof result.object !== 'string' || result.object === 'error')
      throw new ConnectionError(
        'invalid_response',
        'Notion returned an invalid response.',
        answered,
      );
    return result;
  }
  async listTools() {
    const user = await this.#request('users/me', 'GET');
    if (
      user.object !== 'user' ||
      user.type !== 'bot' ||
      record(record(user.bot).owner).type !== 'workspace'
    )
      throw new ConnectionError(
        'unsupported_auth',
        'Use a workspace-owned Notion integration API token, not a personal token.',
      );
    return NOTION_OPERATIONS.map(safeTool);
  }
  async callTool(
    name: string,
    args: unknown,
    dispatch: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn(),
  ) {
    const operation = NOTION_OPERATIONS.find((tool) => tool.name === name);
    if (!operation)
      throw new ConnectionError('forbidden', 'This Notion operation is not supported.');
    if (!(await validateValue(operation.inputSchema, args)))
      throw new ConnectionError('invalid_arguments', 'Invalid Notion tool arguments.');
    const input = record(args);
    const path = operation.idField
      ? operation.path.replace('{id}', encodeURIComponent(String(input[operation.idField])))
      : operation.path;
    const fields = Object.fromEntries(
      Object.entries(input).filter(([key]) => key !== operation.idField),
    );
    const query =
      operation.method === 'GET'
        ? new URLSearchParams(
            Object.entries(fields).map(([key, value]) => [key, String(value)]),
          ).toString()
        : '';
    const body =
      operation.method === 'GET'
        ? undefined
        : operation.name === 'notion_update_block'
          ? fields.changes
          : fields;
    // Validation yields. Re-enter the task/grant fence immediately before request initiation.
    const { pending } = await dispatch(async () => {
      const pending = this.#request(path + (query ? `?${query}` : ''), operation.method, body);
      pending.catch(() => {});
      return { pending };
    });
    const result = await pending;
    const json = JSON.stringify(result);
    return {
      content: [
        {
          type: 'text',
          text:
            json.length <= 50_000
              ? json
              : `${json.slice(0, 50_000)}\n[Preview truncated; complete response is in structuredContent. Use pagination for smaller reads.]`,
        },
      ],
      structuredContent: result,
    };
  }
  close() {
    this.#token = undefined;
  }
}
