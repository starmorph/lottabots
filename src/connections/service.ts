import {
  checkedGrant,
  applyGithubAccess,
  checkVersion,
  type GrantInput,
  type GithubChange,
} from './grants.ts';
import { githubAccessUpdate } from '../../shared/contracts/github.ts';
import { ConnectionCredentials } from '../storage/connection-credentials.ts';
import { isNotionToken, NOTION_DEFINITION, NOTION_ENDPOINT } from './notion-tools.ts';
import type { VaultCipher } from '../vault/cipher.ts';
import { refreshOAuth } from './oauth-refresh.ts';
import { GitHubClient } from '../github/client.ts';
import { CodexPluginAuth, FIGMA_CODEX_DEFINITION } from '../agent-plugins/codex-auth.ts';
import { repositoryIds, type GitGrantSnapshot } from '../../shared/contracts/github.ts';
import { randomUUID } from 'node:crypto';
import { parseJson, record } from '../../shared/contracts/validation.ts';
import { executeConnector, type ExecuteOptions } from './execution.ts';
import { ConnectionError, guardedFetch, publicEndpoint } from './http.ts';
import { McpClient, compileTool } from './mcp.ts';
import { RenderMcpClient } from './render.ts';
import { NotionClient } from './notion.ts';
import { trackRequests } from './request-scope.ts';
import { OAuthBroker } from './oauth.ts';
import { connectorProvider } from './providers.ts';
import { PluginRegistry } from './registry.ts';
import type { ConnectionRepository } from './repository.ts';
import { assertConnectionScope, connectionScope } from './scope.ts';
import { fail, redactedTool, safeTool } from './tool-results.ts';
import type {
  ConnectionContext,
  ConnectionFetch,
  ConnectionRecord,
  ConnectionScope,
  ConnectorClient,
  ConnectorSession,
  ProviderStatus,
} from './types.ts';
type ConnectOptions = ConnectionContext & {
  sessionId: string;
  sessionExpiresAt: number;
  clientId?: string;
  apiKey?: string;
  trustedAuthorizationOrigins?: string[];
};
export type ConnectionServiceOptions = {
  credentialCipher?: VaultCipher | null;
  codexAuth?: CodexPluginAuth;
  repository: ConnectionRepository;
  registry?: PluginRegistry;
  fetch?: ConnectionFetch;
  redirectUri: string;
  clientMetadataUrl?: string;
  now?: () => number;
  scope?: ConnectionScope;
  provider?: (pluginId: string, definitionId: string) => ProviderStatus;
  /** Overrides the connector tool deadline; tests only. */
  toolDeadlineMs?: number;
};
export type CreateConnectionInput = {
  botId?: string;
  pluginId: string;
  definitionId: string;
  name?: string;
  endpoint?: string;
  authProfile: string;
  trusted?: boolean;
};

export class ConnectionService {
  #credentials?: ConnectionCredentials;
  #restoring = new Map<string, Promise<void>>();
  #codexAuth?: CodexPluginAuth;
  #sessions = new Map<string, ConnectorSession>();
  #generations = new Map<string, number>();
  #sessionGenerations = new Map<string, number>();
  #connecting = new Set<string>();
  #closed = false;
  #scope: ConnectionScope | undefined;
  #provider: (pluginId: string, definitionId: string) => ProviderStatus;
  #toolDeadlineMs: number | undefined;
  #tracked = new WeakSet<ConnectorClient>();
  declare repository: ConnectionRepository;
  declare registry: PluginRegistry;
  declare fetch: ConnectionFetch;
  declare now: () => number;
  declare oauth: OAuthBroker;
  declare sweep: NodeJS.Timeout;
  constructor({
    repository,
    registry = new PluginRegistry(),
    fetch = guardedFetch,
    redirectUri,
    clientMetadataUrl,
    now = Date.now,
    scope,
    provider = connectorProvider,
    codexAuth,
    credentialCipher,
    toolDeadlineMs,
  }: ConnectionServiceOptions) {
    this.#toolDeadlineMs = toolDeadlineMs;
    this.#scope = connectionScope(scope);
    if (repository.store?.tenantScoped && !this.#scope)
      fail('invalid_configuration', 'Tenant connections require an immutable owner scope.');
    if (
      this.#scope &&
      repository.store?.workspaceId !== undefined &&
      repository.store.workspaceId !== this.#scope.workspaceId
    )
      fail('invalid_configuration', 'Connection service and repository workspace must match.');
    if (credentialCipher)
      this.#credentials = new ConnectionCredentials(
        repository.store,
        credentialCipher,
        this.#scope,
      );
    this.repository = repository;
    this.registry = registry;
    this.fetch = fetch;
    this.now = now;
    this.#codexAuth = codexAuth;
    this.#provider = (pluginId, definitionId) =>
      pluginId === 'figma' && definitionId === FIGMA_CODEX_DEFINITION
        ? {
            availability: codexAuth ? 'available' : 'setup_required',
            statusMessage: codexAuth
              ? 'Connect through official Codex using the LottaBots Mac sign-in relay.'
              : 'Browser-only Figma sign-in is not available on this Bot Hub.',
          }
        : provider(pluginId, definitionId);
    this.oauth = new OAuthBroker({
      durable: !!this.#credentials,
      fetch,
      redirectUri,
      clientMetadataUrl,
      now,
      scope: this.#scope,
    });
    this.sweep = setInterval(() => {
      this.#codexAuth?.sweep();
      for (const id of this.#sessions.keys()) this.#live(id);
    }, 30_000);
    this.sweep.unref();
  }
  async init() {
    await this.repository.init();
    return this;
  }
  #context(context?: ConnectionContext) {
    assertConnectionScope(this.#scope, context);
  }
  #availability(pluginId: string, definitionId: string) {
    if (pluginId === 'notion' && definitionId === NOTION_DEFINITION && !this.#credentials)
      return {
        availability: 'setup_required',
        statusMessage: 'Configure the gateway vault before saving a team integration token.',
      };
    const { availability, statusMessage } = this.#provider(pluginId, definitionId);
    return { availability, statusMessage };
  }
  #ready(pluginId: string, definitionId: string) {
    if (this.#availability(pluginId, definitionId).availability !== 'available')
      fail('setup_required', this.#availability(pluginId, definitionId).statusMessage);
    const provider = this.#provider(pluginId, definitionId);
    if (provider.availability !== 'available')
      fail(
        'setup_required',
        provider.statusMessage || 'This connector needs setup before it can be connected.',
      );
    return provider;
  }
  async #authorize(context?: ConnectionContext) {
    this.#context(context);
    if (this.#scope && typeof context?.authorize !== 'function')
      fail('unauthorized', 'Fresh connection authorization is required.');
    if (context?.authorize) await context.authorize();
    this.#context(context);
  }
  #drop(id: string) {
    this.#codexAuth?.cancel(id);
    const s = this.#sessions.get(id);
    s?.client?.close?.();
    this.#sessions.delete(id);
    this.#generations.set(id, (this.#generations.get(id) || 0) + 1);
  }
  #live(id: string) {
    const s = this.#sessions.get(id);
    if (s && (s.expiresAt <= this.now() || s.client?.isAlive?.() === false)) {
      this.#drop(id);
      return;
    }
    return s;
  }
  #assert(id: string, session: ConnectorSession) {
    if (this.#closed || this.#live(id) !== session)
      fail('reconnect_required', 'This connection session ended. Connect again.');
  }
  async #ensure(id: string, context?: ConnectionContext) {
    if (this.#live(id) || !this.#credentials || this.#closed || this.#connecting.has(id)) return;
    await this.#authorize(context);
    const existing = this.#restoring.get(id);
    if (existing) {
      await existing;
      await this.#authorize(context);
      return;
    }
    const restoring = this.#restore(id, context);
    this.#restoring.set(id, restoring);
    try {
      await restoring;
    } finally {
      if (this.#restoring.get(id) === restoring) this.#restoring.delete(id);
    }
  }
  async #restore(id: string, context?: ConnectionContext) {
    const credentials = this.#credentials!;
    const generation = this.#generations.get(id) || 0;
    const c = await this.repository.connection(id);
    if (
      (c.authProfile !== 'oauth' && !isNotionToken(c)) ||
      c.status !== 'connected' ||
      c.definitionId === FIGMA_CODEX_DEFINITION
    )
      return;
    const provider = this.#ready(c.pluginId, c.definitionId);
    const definition = this.registry.definition(c.pluginId, c.definitionId);
    if (
      (definition.endpoint && definition.endpoint !== c.endpoint) ||
      (provider.oauth &&
        (new URL(provider.oauth.issuer).href !== c.issuer ||
          provider.oauth.clientId !== c.clientId))
    )
      return;
    const guard = async () => {
      await this.#authorize(context);
      if (this.#closed || generation !== (this.#generations.get(id) || 0))
        fail('reconnect_required', 'Connection changed while restoring access.');
      const latest = await this.repository.connection(id);
      if (
        this.#closed ||
        generation !== (this.#generations.get(id) || 0) ||
        latest.status !== 'connected' ||
        latest.version !== c.version
      )
        fail('reconnect_required', 'Connection changed while restoring access.');
    };
    let saved = await credentials.load(c);
    if (!saved) return;
    await guard();
    if (saved.tokens.expiresAt <= this.now()) {
      if (
        !saved.tokens.refreshToken ||
        !provider.oauth ||
        (saved.tokens.refreshExpiresAt ?? Number.MAX_SAFE_INTEGER) <= this.now()
      )
        return;
      if (!(await credentials.claimRefresh(id, saved.version, guard))) return;
      try {
        await guard();
        if (this.#closed || generation !== (this.#generations.get(id) || 0))
          fail('reconnect_required', 'Connection changed before renewal.');
        const tokens = await refreshOAuth(c, saved.tokens, provider.oauth, this.fetch, this.now);
        await credentials.save(c, tokens, guard);
        saved = { ...saved, tokens };
      } catch (error) {
        // Leave the consumed refresh receipt in place after an uncertain exchange.
        // A later deployment cannot replay it. Disconnect/reconnect removes it.
        await guard();
        await this.#saveError(c, error);
        throw error;
      }
    }
    const tools = [];
    for (const t of c.tools ?? [])
      tools.push(await compileTool({ ...t, annotations: { readOnlyHint: t.effect === 'read' } }));
    await guard();
    if (this.#closed || generation !== (this.#generations.get(id) || 0))
      fail('reconnect_required', 'Connection changed while restoring access.');
    this.#sessions.set(id, {
      sessionId: '',
      ...this.#scope,
      expiresAt: saved.tokens.expiresAt,
      token: saved.tokens.accessToken,
      checked: true,
      persistent: true,
      tools,
    });
  }
  async #saved(c: ConnectionRecord) {
    if (
      !this.#credentials ||
      c.status !== 'connected' ||
      (c.authProfile !== 'oauth' && !isNotionToken(c))
    )
      return false;
    const provider = this.#provider(c.pluginId, c.definitionId);
    const definition = this.registry.definition(c.pluginId, c.definitionId);
    if (
      provider.availability !== 'available' ||
      (definition.endpoint && definition.endpoint !== c.endpoint) ||
      (provider.oauth &&
        (new URL(provider.oauth.issuer).href !== c.issuer ||
          provider.oauth.clientId !== c.clientId))
    )
      return false;
    return this.#credentials.available(c.id, this.now());
  }
  #redact(value: unknown, extra: (string | undefined)[] = []) {
    let json = JSON.stringify(value);
    for (const s of this.#sessions.values()) if (s.token) extra.push(s.token);
    for (const token of extra)
      if (token) json = json.split(JSON.stringify(token).slice(1, -1)).join('[redacted]');
    return parseJson(json);
  }
  async state(context?: ConnectionContext) {
    this.#context(context);
    const installed = new Set((await this.repository.listInstallations()).map((p) => p.id));
    return {
      plugins: this.registry.list().map((p) => {
        const connections = p.connections.map((d) => ({ ...d, ...this.#availability(p.id, d.id) }));
        const availability = connections.some((d) => d.availability === 'available')
          ? 'available'
          : connections.some((d) => d.availability === 'setup_required')
            ? 'setup_required'
            : 'coming_soon';
        const statusMessage =
          connections.find((d) => d.availability === availability)?.statusMessage || '';
        return { ...p, connections, availability, statusMessage, installed: installed.has(p.id) };
      }),
      connections: await Promise.all(
        (await this.repository.connections()).map((c) => this.#public(c)),
      ),
    };
  }
  async #public(c: ConnectionRecord) {
    const session = this.#live(c.id);
    const saved = await this.#saved(c);
    const status = this.#connecting.has(c.id)
      ? 'connecting'
      : session?.checked || saved
        ? 'connected'
        : c.status === 'connecting' ||
            (['oauth', 'api-key'].includes(c.authProfile) && c.status === 'connected')
          ? 'reconnect_required'
          : c.status === 'connected'
            ? 'not_connected'
            : c.status;
    return {
      ...c,
      status,
      unattended: session?.persistent === true || saved,
      clientRegistration: this.#provider(c.pluginId, c.definitionId).oauth ? 'managed' : 'public',
      statusMessage:
        status === 'reconnect_required'
          ? 'Authorization expired or is no longer available. Reconnect to continue.'
          : c.statusMessage || '',
      grants: await this.repository.grants(c.id),
    };
  }
  async install(pluginId: string, context?: ConnectionContext) {
    this.#context(context);
    const p = this.registry.get(pluginId);
    await this.repository.install({ id: p.id, version: p.version });
    return { ok: true };
  }
  async create(
    { pluginId, definitionId, name, endpoint, authProfile, trusted, botId }: CreateConnectionInput,
    context?: ConnectionContext,
  ) {
    this.#context(context);
    if (trusted !== true)
      fail('trust_required', 'Review and explicitly trust this service before adding it.');
    if (!(await this.repository.listInstallations()).some((p) => p.id === pluginId))
      fail('not_installed', 'Install this plugin first.');
    const d = this.registry.definition(pluginId, definitionId);
    this.#ready(pluginId, definitionId);
    if (definitionId === FIGMA_CODEX_DEFINITION) {
      if (!botId) fail('invalid_bot', 'Choose a bot for this plugin.');
      await this.repository.store.bot(botId);
    } else if (botId !== undefined)
      fail('invalid_bot', 'Bot ownership applies only to agent plugins.');
    if (
      !d.authProfiles.includes(authProfile) ||
      (!['none', 'oauth'].includes(authProfile) &&
        !(
          authProfile === 'api-key' &&
          ((pluginId === 'render' && definitionId === 'render-api-key') ||
            (pluginId === 'notion' &&
              definitionId === NOTION_DEFINITION &&
              d.endpoint === NOTION_ENDPOINT))
        ))
    )
      fail(
        'unsupported_auth',
        'This authentication profile is not supported. Federation requires a verified adapter.',
      );
    if (d.endpoint && endpoint && publicEndpoint(endpoint) !== d.endpoint)
      fail('invalid_endpoint', 'This plugin uses its registered service endpoint.');
    const c = {
      ...(botId ? { botId } : {}),
      id: randomUUID(),
      pluginId,
      definitionId,
      name: String(name || d.name).slice(0, 100),
      endpoint: publicEndpoint(d.endpoint || endpoint),
      authProfile,
      scopes: d.scopes,
      createdAt: this.now(),
      version: 1,
      status: 'not_connected',
      statusMessage: '',
      tools: [],
      trustedAuthorizationOrigins: [],
    };
    await this.repository.saveConnection(c);
    return this.#public(c);
  }
  async connect(
    id: string,
    {
      sessionId,
      sessionExpiresAt,
      clientId,
      apiKey,
      trustedAuthorizationOrigins = [],
      userId,
      workspaceId,
      authorize,
    }: ConnectOptions,
  ): Promise<Awaited<ReturnType<ConnectionService['check']>> | { authorizationUrl: string }> {
    const context = { userId, workspaceId, authorize };
    await this.#authorize(context);
    const generation = this.#generations.get(id) || 0,
      sessionGeneration = this.#sessionGenerations.get(sessionId) || 0;
    const c = await this.repository.connection(id);
    const provider = this.#ready(c.pluginId, c.definitionId);
    const definition = this.registry.definition(c.pluginId, c.definitionId);
    if (definition.endpoint && definition.endpoint !== c.endpoint)
      fail(
        'invalid_endpoint',
        'This connection no longer matches its registered service endpoint.',
      );
    if (this.#closed) fail('connection_error', 'Connections are unavailable.');
    if (
      !sessionId ||
      !Number.isFinite(sessionExpiresAt) ||
      sessionExpiresAt <= this.now() ||
      generation !== (this.#generations.get(id) || 0) ||
      sessionGeneration !== (this.#sessionGenerations.get(sessionId) || 0)
    )
      fail('reconnect_required', 'Sign in again before connecting.');
    if (this.#connecting.has(id))
      fail('connection_busy', 'This connection is already being checked or authorized.');
    if (c.authProfile === 'api-key') {
      if (
        !isNotionToken(c) &&
        (c.pluginId !== 'render' ||
          c.definitionId !== 'render-api-key' ||
          c.endpoint !== 'https://mcp.render.com/mcp')
      )
        fail('unsupported_auth', 'API tokens require a supported official connection.');
      // Only printable, non-whitespace ASCII can enter the Authorization header.
      if (typeof apiKey !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(apiKey))
        fail('invalid_credentials', 'Enter a valid API token.');
    } else if (apiKey !== undefined)
      fail('unsupported_auth', 'This connection does not accept an API key.');
    this.#drop(id);
    this.oauth.cancel(id);
    this.#connecting.add(id);
    const connectGeneration = this.#generations.get(id);
    try {
      await this.#credentials?.remove(id);
      if (this.#codexAuth?.supports(c)) {
        const result = await this.#codexAuth.begin(c, {
          sessionId,
          sessionExpiresAt,
          authorize: () => this.#authorize(context),
        });
        await this.#authorize(context);
        if (
          this.#closed ||
          sessionExpiresAt <= this.now() ||
          sessionGeneration !== (this.#sessionGenerations.get(sessionId) || 0)
        ) {
          this.#codexAuth.cancel(c.id);
          fail('reconnect_required', 'Authorization was cancelled. Connect again.');
        }
        await this.repository.saveConnection({ ...c, status: 'connecting' });
        return result;
      }
      if (c.authProfile === 'none' || c.authProfile === 'api-key') {
        await this.#authorize(context);
        if (
          this.#closed ||
          sessionExpiresAt <= this.now() ||
          sessionGeneration !== (this.#sessionGenerations.get(sessionId) || 0) ||
          connectGeneration !== this.#generations.get(id)
        )
          fail('reconnect_required', 'Authorization was cancelled. Connect again.');
        const session: ConnectorSession = {
          sessionId,
          ...this.#scope,
          expiresAt: sessionExpiresAt,
          checked: false,
          ...(c.authProfile === 'api-key' ? { token: apiKey } : {}),
        };
        this.#sessions.set(id, session);
        let savedVersion: string | undefined;
        try {
          const checked = await this.check(id, context);
          if (isNotionToken(c)) {
            const credentials = this.#credentials;
            if (!credentials || !session.token)
              fail(
                'credential_storage_unavailable',
                'Encrypted connection storage is unavailable.',
              );
            const latest = await this.repository.connection(id);
            savedVersion = await credentials.save(
              latest,
              { accessToken: session.token, expiresAt: Number.MAX_SAFE_INTEGER, scopes: [] },
              async () => {
                await this.#authorize(context);
                this.#assert(id, session);
                if (sessionGeneration !== (this.#sessionGenerations.get(sessionId) || 0))
                  fail('reconnect_required', 'Authorization was cancelled. Connect again.');
              },
            );
            this.#assert(id, session);
            session.expiresAt = Number.MAX_SAFE_INTEGER;
            session.persistent = true;
          }
          return { ...checked, unattended: session.persistent === true };
        } catch (error) {
          if (savedVersion) await this.#credentials?.remove(id, savedVersion);
          if (this.#live(id) === session) this.#drop(id);
          throw error;
        }
      }
      const origins = trustedAuthorizationOrigins.map((o) => new URL(publicEndpoint(o)).origin);
      const result = await this.oauth.begin({
        connectionId: id,
        endpoint: c.endpoint,
        sessionId,
        clientId: clientId || c.clientId,
        trustedAuthorizationOrigins: origins,
        scopes: c.scopes,
        userId,
        workspaceId,
        provider: provider.oauth,
      });
      try {
        await this.#authorize(context);
      } catch (error) {
        this.oauth.cancel(id);
        throw error;
      }
      await this.repository.saveConnection({
        ...c,
        issuer: result.metadata.issuer,
        clientId: result.metadata.clientId,
        scopes: result.metadata.scopes,
        trustedAuthorizationOrigins: origins,
        status: 'connecting',
      });
      return { authorizationUrl: result.authorizationUrl };
    } catch (error) {
      this.#codexAuth?.cancel(id);
      await this.#saveError(c, error);
      throw error;
    } finally {
      this.#connecting.delete(id);
    }
  }
  async complete({
    callbackUrl,
    sessionId,
    sessionExpiresAt,
    userId,
    workspaceId,
    authorize,
  }: ConnectOptions & { callbackUrl: string }) {
    const context = { userId, workspaceId, authorize };
    await this.#authorize(context);
    const sessionGeneration = this.#sessionGenerations.get(sessionId) || 0,
      generations = new Map(this.#generations);
    if (!Number.isFinite(sessionExpiresAt) || sessionExpiresAt <= this.now())
      fail('reconnect_required', 'Your app session expired. Sign in again.');
    const delegated = this.#codexAuth?.owns(callbackUrl)
      ? await this.#codexAuth.complete(callbackUrl, {
          sessionId,
          sessionExpiresAt,
          authorize: () => this.#authorize(context),
        })
      : undefined;
    const result =
      delegated ?? (await this.oauth.complete({ callbackUrl, sessionId, userId, workspaceId }));
    let c: ConnectionRecord;
    try {
      c = await this.repository.connection(result.connectionId);
      await this.#authorize(context);
    } catch (error) {
      delegated?.client.close?.();
      throw error;
    }
    if (
      this.#closed ||
      sessionExpiresAt <= this.now() ||
      sessionGeneration !== (this.#sessionGenerations.get(sessionId) || 0) ||
      (generations.get(c.id) || 0) !== (this.#generations.get(c.id) || 0)
    ) {
      delegated?.client.close?.();
      fail('reconnect_required', 'Authorization was cancelled. Connect again.');
    }
    this.#drop(c.id);
    const session: ConnectorSession = {
      sessionId,
      ...this.#scope,
      ...('accessToken' in result ? { token: result.accessToken } : { client: result.client }),
      expiresAt:
        this.#credentials && 'accessToken' in result
          ? result.expiresAt
          : Math.min(result.expiresAt, sessionExpiresAt),
      checked: false,
    };
    this.#sessions.set(c.id, session);
    let savedVersion: string | undefined;
    try {
      await this.repository.saveConnection({
        ...c,
        ...('issuer' in result
          ? { issuer: result.issuer, clientId: result.clientId, scopes: result.scopes }
          : {}),
        status: 'connected',
      });
      this.#assert(c.id, session);
      await this.#authorize(context);
      const checked = await this.check(c.id, context);
      if (this.#credentials && 'accessToken' in result) {
        const latest = await this.repository.connection(c.id);
        savedVersion = await this.#credentials.save(latest, result, async () => {
          await this.#authorize(context);
          this.#assert(c.id, session);
        });
        this.#assert(c.id, session);
        session.persistent = true;
      }
      return { ...checked, unattended: session.persistent === true };
    } catch (error) {
      if (savedVersion) await this.#credentials?.remove(c.id, savedVersion);
      if (this.#live(c.id) === session) this.#drop(c.id);
      throw error;
    }
  }
  async #saveError(c: ConnectionRecord, error: unknown) {
    const status =
      record(error).code === 'unsupported_auth'
        ? 'unsupported_auth'
        : record(error).code === 'reconnect_required'
          ? 'reconnect_required'
          : 'error';
    await this.repository.saveConnection({
      ...c,
      status,
      statusMessage:
        error instanceof ConnectionError
          ? error.message
          : 'Connection failed. Review the service and try again.',
    });
  }
  async #client(c: ConnectionRecord, s: ConnectorSession) {
    if (!s.client) {
      const d = this.registry.definition(c.pluginId, c.definitionId);
      const fetch = trackRequests(this.fetch);
      let client: ConnectorClient;
      if (d.transport === 'mcp') {
        // Sessions restored from saved credentials have no live MCP session.
        // The handshake runs before any tool call, so a failure here sends nothing.
        const mcp = new McpClient({ endpoint: c.endpoint, token: s.token, fetch });
        await mcp.initialize();
        client = mcp;
      } else
        client = await this.registry.adapter(d.adapter!)({
          endpoint: c.endpoint,
          accessToken: s.token,
          fetch,
        });
      // These clients send every request through the fetch they were given, so a
      // call knows exactly when its request starts. Other adapters stay untracked.
      const tracked =
        client instanceof McpClient ||
        client instanceof NotionClient ||
        client instanceof GitHubClient;
      if (c.pluginId === 'render' && ['render', 'render-api-key'].includes(c.definitionId))
        client = new RenderMcpClient(client);
      if (tracked) this.#tracked.add(client);
      s.client = client;
    }
    return s.client;
  }
  async check(id: string, context?: ConnectionContext) {
    this.#context(context);
    await this.#ensure(id, context);
    const c = await this.repository.connection(id),
      s = this.#live(id);
    if (!s) fail('reconnect_required', 'Connect this service before checking its tools.');
    try {
      await this.#authorize(context);
      const client = await this.#client(c, s),
        discovered = await client.listTools();
      this.#assert(id, s);
      await this.#authorize(context);
      // Trust is explicit at connection setup; annotations still never grant access.
      const redacted = this.#redact(discovered.map(safeTool));
      if (!Array.isArray(redacted)) fail('invalid_tools', 'Invalid redacted tools.');
      const tools = redacted.map(redactedTool);
      s.tools = [];
      for (const t of tools)
        s.tools.push(
          await compileTool({ ...t, annotations: { readOnlyHint: t.effect === 'read' } }),
        );
      this.#assert(id, s);
      s.checked = true;
      const latest = await this.repository.connection(id);
      await this.repository.saveConnection({
        ...latest,
        tools,
        status: 'connected',
        statusMessage: 'Tools discovered. Choose which bots may use them.',
      });
      const result = await this.#public({
        ...latest,
        tools,
        status: 'connected',
        statusMessage: 'Tools discovered. Choose which bots may use them.',
      });
      await this.#authorize(context);
      this.#assert(id, s);
      return result;
    } catch (error) {
      s.checked = false;
      if (this.#live(id) === s) this.#drop(id);
      await this.#saveError(c, error);
      throw error;
    }
  }
  async disconnect(id: string, context?: ConnectionContext) {
    await this.#authorize(context);
    this.oauth.cancel(id);
    this.#drop(id);
    const c = await this.repository.connection(id);
    const remove = async () => {
      await this.#authorize(context);
      await this.#credentials?.remove(id);
      await this.repository.saveConnection({
        ...c,
        status: 'not_connected',
        statusMessage: 'Disconnected.',
        version: c.version + 1,
      });
    };
    if (this.#credentials) await this.repository.store.transaction(remove);
    else await remove();
    return { ok: true };
  }
  clearSession(sessionId: string) {
    this.#codexAuth?.clearSession(sessionId);
    this.#sessionGenerations.set(sessionId, (this.#sessionGenerations.get(sessionId) || 0) + 1);
    this.oauth.clearSession(sessionId);
    for (const [id, s] of this.#sessions)
      if (s.sessionId === sessionId && !s.persistent) this.#drop(id);
  }
  async grant(id: string, input: GrantInput, context?: ConnectionContext) {
    this.#context(context);
    const connection = await this.repository.connection(id);
    if (connection.botId && connection.botId !== input.botId)
      fail('forbidden', 'This agent plugin belongs to another bot.');
    return this.repository.grant(id, input.botId, checkedGrant(connection, input));
  }
  async #github(id: string, context?: ConnectionContext) {
    await this.#authorize(context);
    await this.#ensure(id, context);
    const connection = await this.repository.connection(id),
      session = this.#live(id);
    if (
      connection.pluginId !== 'github' ||
      connection.definitionId !== 'github-app' ||
      !session?.checked
    )
      fail('reconnect_required', 'Connect the GitHub App first.');
    const client = await this.#client(connection, session);
    if (!(client instanceof GitHubClient))
      fail('invalid_configuration', 'GitHub adapter unavailable.');
    this.#assert(id, session);
    return { connection, session, client };
  }
  async githubRepositories(id: string, context?: ConnectionContext) {
    const { connection, session, client } = await this.#github(id, context);
    const repositories = await client.repositories();
    await this.#authorize(context);
    this.#assert(id, session);
    const slug = process.env.GITHUB_APP_SLUG;
    if (!slug || !/^[a-z0-9-]+$/.test(slug)) fail('setup_required', 'GitHub App slug is missing.');
    return {
      repositories,
      selectedIds: connection.repositoryIds ?? [],
      installUrl: `https://github.com/apps/${slug}/installations/new`,
    };
  }
  async selectGithubRepositories(id: string, value: unknown, context?: ConnectionContext) {
    return this.#updateGithubAccess(
      id,
      { kind: 'selection', repositoryIds: repositoryIds(value) },
      context,
    );
  }
  async saveGithubAccess(id: string, value: unknown, context?: ConnectionContext) {
    return this.#updateGithubAccess(id, githubAccessUpdate(value), context);
  }
  async #updateGithubAccess(id: string, update: GithubChange, context?: ConnectionContext) {
    const { connection, session, client } = await this.#github(id, context);
    if (update.kind !== 'selection') checkVersion(connection, update.expectedVersion);
    const available = await client.repositories();
    if (update.repositoryIds.some((repo) => !available.some((item) => item.id === repo)))
      fail('forbidden', 'GitHub did not grant access to a selected repository.');
    return applyGithubAccess(this.repository, connection, update, async () => {
      await this.#authorize(context);
      this.#assert(id, session);
    });
  }
  async gitGrants(botId: string, context?: ConnectionContext): Promise<GitGrantSnapshot[]> {
    this.#context(context);
    const result: GitGrantSnapshot[] = [];
    for (const grant of await this.repository.botGrants(botId)) {
      const c = await this.repository.connection(grant.connectionId);
      if (
        c.definitionId !== 'github-app' ||
        !this.#live(c.id)?.checked ||
        !grant.gitAccess ||
        grant.gitAccess === 'none'
      )
        continue;
      const ids = (grant.repositoryIds ?? []).filter((id) => c.repositoryIds?.includes(id));
      if (ids.length)
        result.push({
          connectionId: c.id,
          version: grant.version,
          connectionVersion: c.version,
          authorizationGeneration: this.#generations.get(c.id) ?? 0,
          repositoryIds: ids,
        });
    }
    return result;
  }
  async gitRepositories(botId: string, snapshots: GitGrantSnapshot[], context: ConnectionContext) {
    const result: { connectionId: string; id: number; fullName: string }[] = [];
    for (const snapshot of snapshots) {
      const { client } = await this.#github(snapshot.connectionId, context);
      await this.assertGitGrant(botId, snapshot, undefined, false, context);
      const available = await client.repositories();
      await this.assertGitGrant(botId, snapshot, undefined, false, context);
      for (const id of snapshot.repositoryIds) {
        const repo = available.find((repo) => repo.id === id);
        if (!repo) fail('forbidden', 'A granted repository is no longer accessible.');
        result.push({ connectionId: snapshot.connectionId, id, fullName: repo.fullName });
      }
    }
    return result;
  }
  async assertGitGrant(
    botId: string,
    snapshot: GitGrantSnapshot,
    repositoryId: number | undefined,
    write: boolean,
    context: ConnectionContext,
  ) {
    await this.#authorize(context);
    const c = await this.repository.connection(snapshot.connectionId);
    const grant = (await this.repository.grants(c.id)).find((g) => g.botId === botId);
    if (
      !this.#live(c.id)?.checked ||
      c.definitionId !== 'github-app' ||
      c.version !== snapshot.connectionVersion ||
      (this.#generations.get(c.id) ?? 0) !== snapshot.authorizationGeneration ||
      !grant ||
      grant.version !== snapshot.version ||
      !grant.gitAccess ||
      grant.gitAccess === 'none' ||
      (write && (grant.gitAccess !== 'write' || grant.allowWrites !== true)) ||
      (repositoryId !== undefined &&
        (!snapshot.repositoryIds.includes(repositoryId) ||
          !c.repositoryIds?.includes(repositoryId) ||
          !grant.repositoryIds?.includes(repositoryId)))
    )
      fail('forbidden', 'Git repository access changed or is not granted.');
  }
  async githubGit(
    botId: string,
    snapshot: GitGrantSnapshot,
    repositoryId: number,
    service: 'git-upload-pack' | 'git-receive-pack',
    body: Buffer | undefined,
    protocol: string | undefined,
    context: ConnectionContext,
    dispatch: <T>(fn: () => Promise<T>) => Promise<T>,
  ) {
    const { session, client } = await this.#github(snapshot.connectionId, context);
    const write = service === 'git-receive-pack';
    await this.assertGitGrant(botId, snapshot, repositoryId, write, context);
    const repo = await client.repository(repositoryId);
    if (write && !repo.canPush) fail('forbidden', 'GitHub has not granted write access.');
    const { pending } = await dispatch(async () => {
      await this.assertGitGrant(botId, snapshot, repositoryId, write, context);
      this.#assert(snapshot.connectionId, session);
      const pending = client.git(repo, service, body, protocol);
      pending.catch(() => {});
      return { pending };
    });
    const response = await pending;
    await this.assertGitGrant(botId, snapshot, repositoryId, write, context);
    this.#assert(snapshot.connectionId, session);
    return response;
  }
  async toolsForBot(botId: string, context?: ConnectionContext) {
    this.#context(context);
    const result = [];
    for (const g of await this.repository.botGrants(botId)) {
      const c = await this.repository.connection(g.connectionId);
      const available = !!this.#live(c.id)?.checked || (await this.#saved(c));
      // Expose unavailable status so the agent can ask for reconnect without compute.
      for (const t of c.tools ?? [])
        if (g.tools.includes(t.name) && (t.effect === 'read' || g.allowWrites))
          result.push({
            connectionId: c.id,
            connectionName: c.name,
            ...(c.definitionId === 'github-app'
              ? {
                  repositoryIds: (g.repositoryIds ?? []).filter((id) =>
                    c.repositoryIds?.includes(id),
                  ),
                  gitAccess: g.gitAccess ?? 'none',
                }
              : {}),
            ...safeTool(t),
            available,
          });
    }
    return result;
  }
  async execute(options: ExecuteOptions) {
    this.#context(options);
    await this.#ensure(options.connectionId, options);
    return executeConnector(
      {
        repository: this.repository,
        context: (value) => this.#context(value),
        live: (id) => this.#live(id),
        assert: (id, session) => this.#assert(id, session),
        client: (connection, session) => this.#client(connection, session),
        redact: (value, extra) => this.#redact(value, extra),
        tracksRequests: (client) => this.#tracked.has(client),
        ...(this.#toolDeadlineMs === undefined ? {} : { deadlineMs: this.#toolDeadlineMs }),
      },
      options,
    );
  }
  close() {
    this.#codexAuth?.close();
    this.#closed = true;
    clearInterval(this.sweep);
    this.oauth.close();
    for (const id of this.#sessions.keys()) this.#drop(id);
  }
}
