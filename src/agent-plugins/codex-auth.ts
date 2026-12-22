import { isRecord } from '../../shared/contracts/validation.ts';
import { ConnectionError } from '../connections/http.ts';
import type { ConnectionRecord, ConnectorClient } from '../connections/types.ts';
import { CodexFigmaClient, type CodexMcpTransport } from './codex-client.ts';

export const FIGMA_CODEX_DEFINITION = 'figma-codex';
export const PLUGIN_RELAY_PORT = 41986;
export type CodexAuthContext = {
  sessionId: string;
  sessionExpiresAt: number;
  authorize?: () => Promise<unknown>;
};
type Flow = {
  connectionId: string;
  sessionId: string;
  expiresAt: number;
  state: string;
  redirect: URL;
  transport: CodexMcpTransport;
};
export type CodexTransportFactory = (
  botId: string,
  expiresAt: number,
  authorize: () => Promise<unknown>,
) => Promise<CodexMcpTransport>;
const invalid = () =>
  new ConnectionError(
    'reconnect_required',
    'Figma sign-in expired or could not be verified. Start a new connection.',
  );

/** OAuth belongs to official Codex. Only its state and private transport live here. */
export class CodexPluginAuth {
  #flows = new Map<string, Flow>();
  #pending = new Map<string, { sessionId: string; cancelled: boolean }>();
  #open: CodexTransportFactory;
  #callback: URL;
  #now: () => number;
  #closed = false;
  constructor(open: CodexTransportFactory, callback: string, now = Date.now) {
    this.#open = open;
    this.#callback = new URL(callback);
    this.#now = now;
  }
  supports(connection: Pick<ConnectionRecord, 'pluginId' | 'definitionId'>) {
    return connection.pluginId === 'figma' && connection.definitionId === FIGMA_CODEX_DEFINITION;
  }
  async begin(connection: ConnectionRecord, context: CodexAuthContext) {
    this.sweep();
    if (
      this.#closed ||
      !this.supports(connection) ||
      !connection.botId ||
      context.sessionExpiresAt <= this.#now()
    )
      throw invalid();
    if (this.#pending.size + this.#flows.size >= 32)
      throw new ConnectionError('connection_busy', 'Finish an existing plugin sign-in first.');
    this.cancel(connection.id);
    const pending = { sessionId: context.sessionId, cancelled: false };
    this.#pending.set(connection.id, pending);
    let transport: CodexMcpTransport | undefined;
    const expiresAt = Math.min(context.sessionExpiresAt, this.#now() + 8 * 3600_000);
    const authorize = context.authorize ?? (async () => undefined);
    try {
      await authorize();
      transport = await this.#open(connection.botId, expiresAt, authorize);
      if (pending.cancelled || this.#closed) throw invalid();
      const result = await transport.request('mcpServer/oauth/login', {
        name: 'figma',
        timeoutSecs: 600,
      });
      if (!isRecord(result) || typeof result.authorizationUrl !== 'string') throw invalid();
      const authorization = new URL(result.authorizationUrl);
      const redirect = new URL(authorization.searchParams.get('redirect_uri') ?? '');
      const state = authorization.searchParams.get('state');
      if (
        authorization.origin !== 'https://www.figma.com' ||
        authorization.pathname !== '/oauth/mcp' ||
        authorization.username ||
        authorization.password ||
        authorization.hash ||
        !state ||
        state.length > 512 ||
        authorization.searchParams.getAll('state').length !== 1 ||
        redirect.origin !== `http://127.0.0.1:${PLUGIN_RELAY_PORT}` ||
        redirect.pathname !== '/callback' ||
        redirect.search ||
        redirect.hash
      )
        throw invalid();
      await authorize();
      if (pending.cancelled || this.#closed || context.sessionExpiresAt <= this.#now())
        throw invalid();
      this.#flows.set(state, {
        connectionId: connection.id,
        sessionId: context.sessionId,
        expiresAt: Math.min(expiresAt, this.#now() + 600_000),
        state,
        redirect,
        transport,
      });
      // The local relay sends the browser to the ordinary, session-bound hosted callback.
      const relay = new URL(`http://127.0.0.1:${PLUGIN_RELAY_PORT}/start`);
      relay.searchParams.set('authorization', authorization.href);
      relay.searchParams.set('return', this.#callback.href);
      return { authorizationUrl: authorization.href, relayUrl: relay.href };
    } catch (error) {
      transport?.close();
      throw error;
    } finally {
      if (this.#pending.get(connection.id) === pending) this.#pending.delete(connection.id);
    }
  }
  owns(callback: string) {
    const url = new URL(callback);
    return this.#flows.has(url.searchParams.get('state') ?? '');
  }
  async complete(
    callback: string,
    context: CodexAuthContext,
  ): Promise<{ connectionId: string; expiresAt: number; client: ConnectorClient }> {
    this.sweep();
    const url = new URL(callback),
      state = url.searchParams.get('state');
    const flow = state ? this.#flows.get(state) : undefined;
    if (
      !flow ||
      this.#closed ||
      flow.sessionId !== context.sessionId ||
      url.origin !== this.#callback.origin ||
      url.pathname !== this.#callback.pathname ||
      url.hash ||
      url.username ||
      url.password ||
      url.href.length > 8192 ||
      ['state', 'code', 'iss', 'error'].some((key) => url.searchParams.getAll(key).length > 1) ||
      context.sessionExpiresAt <= this.#now()
    )
      throw invalid();
    await context.authorize?.();
    if (this.#flows.get(flow.state) !== flow || flow.expiresAt <= this.#now()) throw invalid();
    // Consume before the one-time code is forwarded. No uncertain exchange is retried.
    this.#flows.delete(flow.state);
    try {
      if (
        url.searchParams.has('error') ||
        !url.searchParams.get('code') ||
        url.searchParams.get('iss') !== 'https://api.figma.com'
      )
        throw invalid();
      const target = new URL(flow.redirect);
      for (const key of ['code', 'state', 'iss'])
        target.searchParams.set(key, url.searchParams.get(key)!);
      await flow.transport.forwardCallback(target.href);
      if (!(await flow.transport.loginCompleted())) throw invalid();
      await context.authorize?.();
      if (this.#closed || context.sessionExpiresAt <= this.#now()) throw invalid();
      const client = await CodexFigmaClient.open(flow.transport);
      return {
        connectionId: flow.connectionId,
        expiresAt: Math.min(context.sessionExpiresAt, this.#now() + 8 * 3600_000),
        client,
      };
    } catch (error) {
      flow.transport.close();
      throw error;
    }
  }
  cancel(connectionId: string) {
    const pending = this.#pending.get(connectionId);
    if (pending) pending.cancelled = true;
    for (const [state, flow] of this.#flows)
      if (flow.connectionId === connectionId) {
        this.#flows.delete(state);
        flow.transport.close();
      }
  }
  clearSession(sessionId: string) {
    for (const pending of this.#pending.values())
      if (pending.sessionId === sessionId) pending.cancelled = true;
    for (const flow of this.#flows.values())
      if (flow.sessionId === sessionId) this.cancel(flow.connectionId);
  }
  sweep() {
    for (const flow of this.#flows.values())
      if (flow.expiresAt <= this.#now()) this.cancel(flow.connectionId);
  }
  close() {
    this.#closed = true;
    for (const pending of this.#pending.values()) pending.cancelled = true;
    for (const flow of this.#flows.values()) this.cancel(flow.connectionId);
  }
}
