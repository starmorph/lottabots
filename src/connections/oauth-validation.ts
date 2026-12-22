import { randomBytes } from 'node:crypto';
import { ConnectionError, publicEndpoint } from './http.ts';
import type { OAuthProvider } from './types.ts';
export function fail(code: string, message: string): never {
  throw new ConnectionError(code, message);
}
export const opaque = () => randomBytes(32).toString('base64url');
export const FLOW_TTL = 10 * 60_000;
export const MAX_SESSION = 8 * 60 * 60_000;
export const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === 'string');
export async function discardBody(response: Response) {
  try {
    await response.body?.cancel();
  } catch {}
}
export function identifier(value: unknown, name: string) {
  // oxlint-disable-next-line no-control-regex -- Credential and authorization values must reject control bytes.
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\x00-\x20\x7f]/.test(value))
    fail('invalid_configuration', `Invalid ${name}.`);
  return value;
}
export function scopeList(value: unknown) {
  if (
    !strings(value) ||
    value.length > 50 ||
    value.some((v) => !/^[\x21\x23-\x5b\x5d-\x7e]{1,200}$/.test(v))
  )
    fail('unsupported_auth', 'The service returned invalid authorization scopes.');
  return [...new Set(value)].filter((v) => v !== 'offline_access');
}
export function callbackAddress(value: unknown) {
  let url;
  try {
    url = new URL(value as string);
  } catch {
    fail('invalid_configuration', 'Configure an exact OAuth callback URL.');
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))
    )
  )
    fail(
      'invalid_configuration',
      'OAuth callbacks require HTTPS or a loopback development address.',
    );
  return url.href;
}
export function originEndpoint(value: unknown, issuer: string, name: string) {
  const endpoint = publicEndpoint(value);
  if (new URL(endpoint).origin !== new URL(issuer).origin)
    fail('unsupported_auth', `${name} must use the authorization issuer origin.`);
  return endpoint;
}

// Profiles come only from the trusted service registry/configuration, never a
// connection request or remote metadata. Copy the supported fields so mutation
// of the caller's configuration cannot rebind an in-flight authorization.
export function registeredProvider(provider: OAuthProvider, endpoint: string) {
  if (!object(provider)) fail('invalid_configuration', 'Invalid registered OAuth provider.');
  const resource = publicEndpoint(provider.resource);
  if (resource !== publicEndpoint(endpoint))
    fail(
      'invalid_configuration',
      'Registered OAuth provider does not match this connection resource.',
    );
  const issuer = provider.issuer;
  publicEndpoint(issuer);
  const tokenEndpointAuthMethod = provider.tokenEndpointAuthMethod ?? 'none';
  if (!['none', 'client_secret_post', 'client_secret_basic'].includes(tokenEndpointAuthMethod))
    fail('invalid_configuration', 'Unsupported registered client authentication method.');
  if (
    (provider.includeResource !== undefined && typeof provider.includeResource !== 'boolean') ||
    (provider.allowMissingExpiry !== undefined && typeof provider.allowMissingExpiry !== 'boolean')
  )
    fail('invalid_configuration', 'Invalid registered OAuth policy.');
  const clientId = identifier(provider.clientId, 'registered client ID');
  const clientSecret = provider.clientSecret;
  if (
    tokenEndpointAuthMethod !== 'none' &&
    (typeof clientSecret !== 'string' ||
      !clientSecret ||
      clientSecret.length > 4096 ||
      /[\r\n\0]/.test(clientSecret))
  )
    fail('invalid_configuration', 'Configure the registered OAuth client secret on the server.');
  if (tokenEndpointAuthMethod === 'none' && clientSecret !== undefined)
    fail('invalid_configuration', 'A public OAuth client must not supply a client secret.');
  const authorizationScopeParameter = provider.authorizationScopeParameter ?? 'scope';
  const authorizationScopeSeparator = provider.authorizationScopeSeparator ?? ' ';
  const tokenScopeSeparator = provider.tokenScopeSeparator ?? ' ';
  const tokenResponseProfile = provider.tokenResponseProfile ?? 'standard';
  if (
    !['scope', 'user_scope'].includes(authorizationScopeParameter) ||
    ![' ', ','].includes(authorizationScopeSeparator) ||
    ![' ', ','].includes(tokenScopeSeparator) ||
    !['standard', 'slack-user'].includes(tokenResponseProfile)
  )
    fail('invalid_configuration', 'Unsupported registered OAuth response or scope profile.');
  const scopes = scopeList(provider.scopes ?? []);
  if (
    (authorizationScopeSeparator === ',' || tokenScopeSeparator === ',') &&
    scopes.some((s) => s.includes(','))
  )
    fail('invalid_configuration', 'A registered scope cannot contain the scope separator.');
  return Object.freeze({
    resource,
    issuer,
    clientId,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    authorizationEndpoint: publicEndpoint(provider.authorizationEndpoint),
    tokenEndpoint: publicEndpoint(provider.tokenEndpoint),
    tokenEndpointAuthMethod,
    scopes: Object.freeze(scopes),
    includeResource: provider.includeResource !== false,
    allowMissingExpiry: provider.allowMissingExpiry === true,
    authorizationScopeParameter,
    authorizationScopeSeparator,
    tokenScopeSeparator,
    tokenResponseProfile,
  });
}
export const formComponent = (value: string) =>
  new URLSearchParams({ value }).toString().slice('value='.length);
