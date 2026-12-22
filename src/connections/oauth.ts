import { createHash } from 'node:crypto';
import { oauthTokens } from './oauth-tokens.ts';
import { ConnectionError, guardedFetch, publicEndpoint, readJson } from './http.ts';
import { OAuthDiscovery } from './oauth-discovery.ts';
import {
  callbackAddress,
  discardBody,
  fail,
  FLOW_TTL,
  formComponent,
  identifier,
  opaque,
  registeredProvider,
  scopeList,
  strings,
} from './oauth-validation.ts';
import { assertConnectionScope, connectionScope } from './scope.ts';
import type {
  ConnectionFetch,
  ConnectionScope,
  DiscoveryMetadata,
  OAuthProvider,
} from './types.ts';
type RegisteredProvider = ReturnType<typeof registeredProvider>;
type FlowFence = {
  connectionId: string;
  sessionId: string;
  generation: { connection: number | undefined; session: number };
  expiresAt: number;
};
type OAuthFlow = FlowFence & {
  scope?: ConnectionScope;
  metadata: DiscoveryMetadata;
  provider?: RegisteredProvider;
  clientId: string;
  verifier: string;
  scopes: string[];
};
export type OAuthBrokerOptions = {
  durable?: boolean;
  fetch?: ConnectionFetch;
  now?: () => number;
  redirectUri?: string;
  clientMetadataUrl?: string;
  scope?: unknown;
};
export type BeginAuthorization = {
  connectionId: string;
  endpoint: string;
  sessionId: string;
  clientId?: string;
  trustedAuthorizationOrigins?: string[];
  scopes?: readonly string[];
  userId?: string;
  workspaceId?: string;
  provider?: OAuthProvider;
};
export type CompleteAuthorization = {
  callbackUrl: string;
  sessionId: string;
  userId?: string;
  workspaceId?: string;
};

export class OAuthBroker {
  #durable: boolean;
  #fetch;
  #now;
  #redirectUri;
  #discovery: OAuthDiscovery;
  #pending = new Map<string, OAuthFlow>();
  #connectionGeneration = new Map<string, number>();
  #sessionGeneration = new Map<string, number>();
  #closed = false;
  #pruneTimer;
  #scope;
  constructor({
    durable = false,
    fetch = guardedFetch,
    now = Date.now,
    redirectUri,
    clientMetadataUrl,
    scope,
  }: OAuthBrokerOptions = {}) {
    this.#durable = durable;
    this.#scope = connectionScope(scope);
    this.#fetch = fetch;
    this.#now = now;
    this.#redirectUri = callbackAddress(redirectUri);
    this.#discovery = new OAuthDiscovery(
      fetch,
      this.#redirectUri,
      clientMetadataUrl ? publicEndpoint(clientMetadataUrl) : undefined,
    );
    this.#pruneTimer = setInterval(() => this.#prune(), 30_000);
    this.#pruneTimer.unref?.();
  }

  discover(value: string) {
    return this.#discovery.discover(value);
  }
  #prune() {
    for (const [key, flow] of this.#pending)
      if (flow.expiresAt <= this.#now()) this.#pending.delete(key);
  }

  async begin({
    connectionId,
    endpoint,
    sessionId,
    clientId,
    trustedAuthorizationOrigins = [],
    scopes = [],
    userId,
    workspaceId,
    provider,
  }: BeginAuthorization) {
    assertConnectionScope(this.#scope, { userId, workspaceId });
    identifier(connectionId, 'connection');
    identifier(sessionId, 'session');
    if (this.#closed) fail('connection_error', 'The authorization broker is closed.');
    if (!strings(trustedAuthorizationOrigins) || !strings(scopes))
      fail('invalid_configuration', 'Invalid connection authorization settings.');
    this.cancel(connectionId);
    const generation = {
      connection: this.#connectionGeneration.get(connectionId),
      session: this.#sessionGeneration.get(sessionId) || 0,
    };
    this.#prune();
    if (this.#pending.size >= 128)
      fail(
        'connection_error',
        'Too many pending connections. Complete or cancel an existing sign-in.',
      );
    const registered = provider === undefined ? undefined : registeredProvider(provider, endpoint);
    const metadata = registered
      ? {
          resource: registered.resource,
          issuer: registered.issuer,
          authorizationEndpoint: registered.authorizationEndpoint,
          tokenEndpoint: registered.tokenEndpoint,
          scopes: registered.scopes,
        }
      : await this.discover(endpoint);
    const authorizationOrigin = new URL(metadata.issuer).origin;
    if (
      !registered &&
      authorizationOrigin !== new URL(metadata.resource).origin &&
      !trustedAuthorizationOrigins.includes(authorizationOrigin)
    ) {
      const error = new ConnectionError(
        'trust_required',
        'Review and trust this authorization server before connecting.',
      );
      error.authorizationOrigin = authorizationOrigin;
      throw error;
    }
    const selectedScopes = registered
      ? [...registered.scopes]
      : scopeList(scopes.length ? scopes : metadata.scopes);
    if (metadata.scopes.length && selectedScopes.some((s) => !metadata.scopes.includes(s)))
      fail('unsupported_auth', 'The service does not advertise all required permissions.');
    this.#assertCurrent({ connectionId, sessionId, generation, expiresAt: this.#now() + FLOW_TTL });
    const selectedClient = registered
      ? registered.clientId
      : await this.#discovery.client(metadata, clientId);
    const state = opaque(),
      verifier = opaque();
    const authorization = new URL(metadata.authorizationEndpoint);
    authorization.search = new URLSearchParams({
      response_type: 'code',
      client_id: selectedClient,
      redirect_uri: this.#redirectUri,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      ...(!registered || registered.includeResource ? { resource: metadata.resource } : {}),
      ...(selectedScopes.length
        ? {
            [registered?.authorizationScopeParameter ?? 'scope']: selectedScopes.join(
              registered?.authorizationScopeSeparator ?? ' ',
            ),
          }
        : {}),
    }).toString();
    const flow = {
      connectionId,
      sessionId,
      scope: this.#scope,
      metadata,
      provider: registered,
      clientId: selectedClient,
      verifier,
      scopes: selectedScopes,
      generation,
      expiresAt: this.#now() + FLOW_TTL,
    };
    this.#assertCurrent(flow);
    this.#pending.set(state, flow);
    return {
      authorizationUrl: authorization.href,
      metadata: {
        resource: metadata.resource,
        issuer: metadata.issuer,
        clientId: selectedClient,
        scopes: selectedScopes,
      },
    };
  }

  async complete({ callbackUrl, sessionId, userId, workspaceId }: CompleteAuthorization) {
    assertConnectionScope(this.#scope, { userId, workspaceId });
    this.#prune();
    let callback;
    try {
      callback = new URL(callbackUrl);
    } catch {
      fail('invalid_callback', 'Invalid authorization callback.');
    }
    const expected = new URL(this.#redirectUri);
    if (
      callback.origin !== expected.origin ||
      callback.pathname !== expected.pathname ||
      callback.username ||
      callback.password ||
      callback.hash
    )
      fail('invalid_callback', 'Authorization callback does not match this app.');
    for (const key of ['state', 'code', 'error', 'iss'])
      if (callback.searchParams.getAll(key).length > 1)
        fail('invalid_callback', 'Ambiguous authorization callback.');
    const state = callback.searchParams.get('state'),
      flow = this.#pending.get(state ?? '');
    if (!flow || flow.sessionId !== sessionId)
      fail(
        'invalid_callback',
        'Authorization expired or belongs to a different session. Connect again.',
      );
    assertConnectionScope(flow.scope, { userId, workspaceId });
    this.#assertCurrent(flow);
    // Consume before code exchange, including denial/failure. No callback replay.
    this.#pending.delete(state!);
    if (callback.searchParams.has('error'))
      fail('consent_denied', 'Authorization was not completed. You can connect again when ready.');
    const issuer = callback.searchParams.get('iss');
    if (issuer !== null && issuer !== flow.metadata.issuer)
      fail('invalid_callback', 'Authorization issuer did not match.');
    const code = callback.searchParams.get('code');
    // oxlint-disable-next-line no-control-regex -- Credential and authorization values must reject control bytes.
    if (!code || code.length > 4096 || /[\x00-\x20\x7f]/.test(code))
      fail('invalid_callback', 'Authorization did not return a valid code.');
    let response;
    const exchangeStartedAt = this.#now();
    try {
      const params = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: flow.verifier,
        redirect_uri: this.#redirectUri,
        ...(!flow.provider || flow.provider.includeResource
          ? { resource: flow.metadata.resource }
          : {}),
      });
      const headers: Record<string, string> = {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      };
      if (flow.provider?.tokenEndpointAuthMethod === 'client_secret_basic') {
        headers.Authorization = `Basic ${Buffer.from(`${formComponent(flow.clientId)}:${formComponent(flow.provider.clientSecret!)}`).toString('base64')}`;
      } else {
        params.set('client_id', flow.clientId);
        if (flow.provider?.tokenEndpointAuthMethod === 'client_secret_post')
          params.set('client_secret', flow.provider.clientSecret!);
      }
      response = await this.#fetch(flow.metadata.tokenEndpoint, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: params.toString(),
      });
    } catch {
      fail('reconnect_required', 'Authorization exchange could not be confirmed. Connect again.');
    }
    if (response.redirected || !response.ok) {
      await discardBody(response);
      fail(
        'reconnect_required',
        'The service refused authorization or redirected the exchange. Connect again.',
      );
    }
    let tokens;
    try {
      tokens = await readJson(response, { maxBytes: 128_000 });
    } catch {
      fail(
        'reconnect_required',
        'Authorization returned an invalid token response. Connect again.',
      );
    }
    this.#assertCurrent(flow);
    return {
      connectionId: flow.connectionId,
      ...oauthTokens(tokens, {
        provider: flow.provider,
        resource: flow.metadata.resource,
        requestedScopes: flow.scopes,
        exchangeStartedAt,
        durable: this.#durable,
      }),
      issuer: flow.metadata.issuer,
      clientId: flow.clientId,
    };
  }

  #assertCurrent(flow: FlowFence) {
    if (
      this.#closed ||
      flow.expiresAt <= this.#now() ||
      flow.generation.connection !== this.#connectionGeneration.get(flow.connectionId) ||
      flow.generation.session !== (this.#sessionGeneration.get(flow.sessionId) || 0)
    )
      fail('reconnect_required', 'Authorization was cancelled or expired. Connect again.');
  }

  cancel(connectionId: string, sessionId?: string) {
    this.#connectionGeneration.set(
      connectionId,
      (this.#connectionGeneration.get(connectionId) || 0) + 1,
    );
    for (const [state, flow] of this.#pending)
      if (
        flow.connectionId === connectionId &&
        (sessionId === undefined || flow.sessionId === sessionId)
      )
        this.#pending.delete(state!);
  }
  clearSession(sessionId: string) {
    this.#sessionGeneration.set(sessionId, (this.#sessionGeneration.get(sessionId) || 0) + 1);
    for (const [state, flow] of this.#pending)
      if (flow.sessionId === sessionId) this.#pending.delete(state!);
  }
  /** Cancel only this pending native return; never invalidate a newer connection flow. */
  cancelReturn(state: string, sessionId: string) {
    const flow = this.#pending.get(state);
    if (flow?.sessionId === sessionId) this.#pending.delete(state);
  }
  cancelPending() {
    for (const connectionId of this.#connectionGeneration.keys()) this.cancel(connectionId);
  }
  close() {
    this.#closed = true;
    clearInterval(this.#pruneTimer);
    this.#pending.clear();
    this.#discovery.close();
    this.#connectionGeneration.clear();
    this.#sessionGeneration.clear();
  }
}
