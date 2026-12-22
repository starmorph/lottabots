import { record } from '../../shared/contracts/validation.ts';
import { ConnectionError } from './http.ts';
import { fail, MAX_SESSION, object, scopeList } from './oauth-validation.ts';
import type { OAuthProvider } from './types.ts';

export type OAuthTokens = {
  accessToken: string;
  expiresAt: number;
  scopes: string[];
  refreshToken?: string;
  refreshExpiresAt?: number;
};
/** Only the trusted gateway sees this value; never a browser response. */
export function oauthTokens(
  tokens: unknown,
  {
    provider,
    resource,
    requestedScopes,
    exchangeStartedAt,
    durable = false,
  }: {
    provider?: OAuthProvider;
    resource: string;
    requestedScopes: string[];
    exchangeStartedAt: number;
    durable?: boolean;
  },
): OAuthTokens {
  if (!object(tokens) || Object.hasOwn(tokens, 'error') || tokens.ok === false) {
    // Classify documented errors only; never expose provider text or token payloads.
    const reason = record(tokens).error;
    const code =
      reason === 'bad_client_secret' ||
      reason === 'invalid_client_id' ||
      reason === 'invalid_client'
        ? 'oauth_client_rejected'
        : reason === 'bad_redirect_uri' || reason === 'redirect_uri_mismatch'
          ? 'oauth_redirect_rejected'
          : reason === 'invalid_code' ||
              reason === 'invalid_grant' ||
              reason === 'invalid_code_verifier'
            ? 'oauth_code_rejected'
            : 'oauth_exchange_refused';
    const error = new ConnectionError(
      'reconnect_required',
      'The service refused authorization. Connect again.',
    );
    error.authorizationFailure = code;
    throw error;
  }
  if (provider?.tokenResponseProfile === 'slack-user') {
    // Slack's dedicated user endpoint supports RFC OAuth responses (Bearer,
    // no `ok`) as well as its documented legacy user envelope. The endpoint
    // issues user tokens only; never accept bot or nested installation tokens.
    const legacyUser = tokens.ok === true && tokens.token_type === 'user';
    const oauthUser =
      (tokens.ok === undefined || tokens.ok === true) &&
      typeof tokens.token_type === 'string' &&
      tokens.token_type.toLowerCase() === 'bearer';
    if (!legacyUser && !oauthUser)
      fail('unsupported_auth', 'The service did not issue the required user access token.');
    const grantedScope = tokens.scope ?? record(tokens.authed_user).scope;
    tokens = {
      ...tokens,
      token_type: 'bearer',
      // The RFC form uses spaces; Slack's legacy envelope uses commas.
      scope:
        typeof grantedScope === 'string'
          ? grantedScope.split(/[ ,]+/).filter(Boolean).join(',')
          : grantedScope,
    };
  }
  if (!object(tokens)) fail('unsupported_auth', 'Invalid token response.');
  const lifetime =
    tokens.expires_in === undefined && provider?.allowMissingExpiry
      ? (durable ? Number.MAX_SAFE_INTEGER - exchangeStartedAt : MAX_SESSION) / 1000
      : tokens.expires_in;
  if (
    typeof tokens.access_token !== 'string' ||
    !tokens.access_token ||
    tokens.access_token.length > 32_768 ||
    // oxlint-disable-next-line no-control-regex -- Credential and authorization values must reject control bytes.
    /[\x00-\x20\x7f]/.test(tokens.access_token) ||
    typeof tokens.token_type !== 'string' ||
    tokens.token_type.toLowerCase() !== 'bearer' ||
    typeof lifetime !== 'number' ||
    !Number.isFinite(lifetime) ||
    lifetime <= 0
  )
    fail('unsupported_auth', 'The service did not issue a bounded bearer access token.');
  if (tokens.resource !== undefined && tokens.resource !== resource)
    fail('unsupported_auth', 'The access token was issued for a different service.');
  const scopes =
    tokens.scope === undefined
      ? requestedScopes
      : scopeList(
          typeof tokens.scope === 'string'
            ? tokens.scope.split(provider?.tokenScopeSeparator ?? ' ').filter(Boolean)
            : null,
        );
  if (requestedScopes.some((scope) => !scopes.includes(scope)))
    fail('insufficient_scope', 'The service did not grant all requested permissions.');

  const expiresAt = Math.min(
    Number.MAX_SAFE_INTEGER,
    Math.floor(
      exchangeStartedAt + (durable ? lifetime * 1000 : Math.min(lifetime * 1000, MAX_SESSION)),
    ),
  );
  // Retain rotation credentials only for managed providers with a trusted token endpoint.
  const refreshToken =
    durable && provider && typeof tokens.refresh_token === 'string'
      ? tokens.refresh_token
      : undefined;
  if (
    refreshToken !== undefined &&
    (!refreshToken ||
      refreshToken.length > 32768 ||
      // oxlint-disable-next-line no-control-regex -- OAuth credentials must reject control bytes.
      /[\x00-\x20\x7f]/.test(refreshToken))
  )
    fail('unsupported_auth', 'The service returned an invalid refresh token.');
  let refreshExpiresAt: number | undefined;
  if (refreshToken && tokens.refresh_token_expires_in !== undefined) {
    const seconds = tokens.refresh_token_expires_in;
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0)
      fail('unsupported_auth', 'The service returned an invalid refresh lifetime.');
    refreshExpiresAt = Math.min(
      Number.MAX_SAFE_INTEGER,
      Math.floor(exchangeStartedAt + seconds * 1000),
    );
  }
  return {
    accessToken: tokens.access_token,
    expiresAt,
    scopes,
    ...(refreshToken ? { refreshToken, refreshExpiresAt } : {}),
  };
}
