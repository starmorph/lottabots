import { publicEndpoint, readJson } from './http.ts';
import {
  discardBody,
  fail,
  identifier,
  object,
  originEndpoint,
  scopeList,
  strings,
} from './oauth-validation.ts';
import type { ConnectionFetch, DiscoveryMetadata } from './types.ts';

export class OAuthDiscovery {
  #fetch: ConnectionFetch;
  #redirectUri: string;
  #metadataUrl?: string;
  #registrations = new Map<string, string>();
  #registrationRequests = new Map<string, Promise<string>>();
  #closed = false;
  constructor(fetch: ConnectionFetch, redirectUri: string, metadataUrl?: string) {
    this.#fetch = fetch;
    this.#redirectUri = redirectUri;
    this.#metadataUrl = metadataUrl;
  }
  async #document(url: string) {
    let response;
    try {
      response = await this.#fetch(url, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
      });
    } catch {
      fail('connection_error', 'Authorization discovery could not be reached.');
    }
    if (response.redirected) {
      await discardBody(response);
      fail('redirect_rejected', 'Authorization discovery redirects are not allowed.');
    }
    if (response.status === 404) {
      await discardBody(response);
      return null;
    }
    if (!response.ok) {
      await discardBody(response);
      fail('connection_error', 'Authorization discovery failed.');
    }
    let document;
    try {
      document = await readJson(response, { maxBytes: 256_000 });
    } catch {
      fail('unsupported_auth', 'Authorization discovery returned an invalid document.');
    }
    if (!object(document))
      fail('unsupported_auth', 'Authorization discovery returned an invalid document.');
    return document;
  }

  async discover(value: string) {
    const endpoint = publicEndpoint(value),
      resourceUrl = new URL(endpoint);
    const paths = [
      ...new Set([
        `${resourceUrl.origin}/.well-known/oauth-protected-resource${resourceUrl.pathname === '/' ? '' : resourceUrl.pathname}`,
        `${resourceUrl.origin}/.well-known/oauth-protected-resource`,
      ]),
    ];
    let resource;
    for (const path of paths) {
      resource = await this.#document(path);
      if (resource) break;
    }
    if (
      !resource ||
      typeof resource.resource !== 'string' ||
      // URL serializes an empty root path as '/'. Accept only that equivalent
      // spelling; keep all other resource bindings exact.
      (resource.resource !== endpoint &&
        !(endpoint === `${resourceUrl.origin}/` && resource.resource === resourceUrl.origin)) ||
      !strings(resource.authorization_servers) ||
      !resource.authorization_servers.length ||
      resource.authorization_servers.length > 10
    )
      fail(
        'unsupported_auth',
        'This service does not publish compatible resource authorization metadata.',
      );
    const issuer = resource.authorization_servers[0];
    publicEndpoint(issuer); // Validate without changing the exact advertised issuer.
    const issuerUrl = new URL(issuer),
      issuerPath = issuerUrl.pathname === '/' ? '' : issuerUrl.pathname.replace(/\/$/, '');
    const discoveryUrls = [
      ...new Set([
        `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`,
        `${issuerUrl.origin}/.well-known/openid-configuration${issuerPath}`,
        `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`,
      ]),
    ];
    let metadata;
    for (const url of discoveryUrls) {
      metadata = await this.#document(url);
      if (metadata) break;
    }
    if (!metadata || metadata.issuer !== issuer)
      fail('unsupported_auth', 'Authorization metadata does not match the advertised issuer.');
    if (
      !strings(metadata.code_challenge_methods_supported) ||
      !metadata.code_challenge_methods_supported.includes('S256')
    )
      fail('unsupported_auth', 'This service does not advertise required PKCE protection.');
    if (
      !strings(metadata.response_types_supported) ||
      !metadata.response_types_supported.includes('code')
    )
      fail('unsupported_auth', 'This service does not support browser authorization codes.');
    if (
      metadata.grant_types_supported !== undefined &&
      (!strings(metadata.grant_types_supported) ||
        !metadata.grant_types_supported.includes('authorization_code'))
    )
      fail('unsupported_auth', 'This service does not support browser authorization codes.');
    if (
      !strings(metadata.token_endpoint_auth_methods_supported) ||
      !metadata.token_endpoint_auth_methods_supported.includes('none')
    )
      fail(
        'unsupported_auth',
        'This service requires client credentials; secretless authorization is unavailable.',
      );
    return {
      // OAuth resource identifiers are compared as strings by the provider.
      resource: resource.resource,
      issuer,
      authorizationEndpoint: originEndpoint(
        metadata.authorization_endpoint,
        issuer,
        'Authorization endpoint',
      ),
      tokenEndpoint: originEndpoint(metadata.token_endpoint, issuer, 'Token endpoint'),
      registrationEndpoint: metadata.registration_endpoint
        ? originEndpoint(metadata.registration_endpoint, issuer, 'Registration endpoint')
        : null,
      clientMetadataSupported: metadata.client_id_metadata_document_supported === true,
      scopes: resource.scopes_supported === undefined ? [] : scopeList(resource.scopes_supported),
    };
  }

  async client(metadata: DiscoveryMetadata, requested?: string): Promise<string> {
    if (requested) return identifier(requested, 'client ID');
    if (this.#metadataUrl && metadata.clientMetadataSupported) return this.#metadataUrl;
    const key = `${metadata.issuer}\n${this.#redirectUri}`;
    if (this.#registrations.has(key)) return this.#registrations.get(key)!;
    if (!metadata.registrationEndpoint)
      fail(
        'unsupported_auth',
        'Register a public OAuth client and enter its client ID, or configure supported client metadata.',
      );
    // Share concurrent registration and retain a failed result until restart or
    // an explicitly supplied client ID. A failed response may hide a successful create.
    if (!this.#registrationRequests.has(key))
      this.#registrationRequests.set(key, this.#register(metadata, key));
    return this.#registrationRequests.get(key)!;
  }

  async #register(metadata: DiscoveryMetadata, key: string) {
    // Registration is a mutation: a lost response must never cause an automatic retry.
    let response;
    try {
      response = await this.#fetch(metadata.registrationEndpoint!, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          client_name: 'LottaBots',
          redirect_uris: [this.#redirectUri],
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      });
    } catch {
      fail(
        'registration_unknown',
        'Client registration could not be confirmed. Review the service before trying again.',
      );
    }
    if (
      response.redirected ||
      response.status >= 500 ||
      (response.status >= 300 && response.status < 400)
    ) {
      await discardBody(response);
      fail(
        'registration_unknown',
        'Client registration could not be confirmed. Configure an existing public client ID after reviewing the service.',
      );
    }
    if (!response.ok) {
      await discardBody(response);
      fail(
        'unsupported_auth',
        'The service refused public-client registration. Configure an existing public client ID.',
      );
    }
    let result;
    try {
      result = await readJson(response, { maxBytes: 64_000 });
    } catch {
      fail(
        'registration_unknown',
        'Client registration returned an invalid result. Review the service before trying again.',
      );
    }
    if (!object(result) || result.client_secret || result.token_endpoint_auth_method !== 'none')
      fail(
        'unsupported_auth',
        'The service requires a client secret, which this connection policy does not retain.',
      );
    const clientId = identifier(result.client_id, 'registered client ID');
    if (!this.#closed) this.#registrations.set(key, clientId);
    return clientId;
  }

  close() {
    this.#closed = true;
    this.#registrations.clear();
    this.#registrationRequests.clear();
  }
}
