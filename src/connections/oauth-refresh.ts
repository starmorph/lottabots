import { ConnectionError, readJson } from './http.ts';
import { discardBody, formComponent, registeredProvider } from './oauth-validation.ts';
import { oauthTokens, type OAuthTokens } from './oauth-tokens.ts';
import type { ConnectionFetch, ConnectionRecord, OAuthProvider } from './types.ts';

/** A single exchange against current, server-configured provider metadata. Never retries. */
export async function refreshOAuth(
  c: ConnectionRecord,
  old: OAuthTokens,
  configured: OAuthProvider,
  fetch: ConnectionFetch,
  now: () => number,
): Promise<OAuthTokens> {
  const provider = registeredProvider(configured, c.endpoint);
  if (
    new URL(provider.issuer).href !== c.issuer ||
    provider.clientId !== c.clientId ||
    !old.refreshToken ||
    (old.refreshExpiresAt ?? Number.MAX_SAFE_INTEGER) <= now()
  )
    throw new ConnectionError(
      'reconnect_required',
      'This authorization needs to be renewed. Connect again.',
    );
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: old.refreshToken,
  });
  if (provider.includeResource) params.set('resource', provider.resource);
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
  if (provider.tokenEndpointAuthMethod === 'client_secret_basic')
    headers.Authorization = `Basic ${Buffer.from(`${formComponent(provider.clientId)}:${formComponent(provider.clientSecret!)}`).toString('base64')}`;
  else {
    params.set('client_id', provider.clientId);
    if (provider.tokenEndpointAuthMethod === 'client_secret_post')
      params.set('client_secret', provider.clientSecret!);
  }
  const exchangeStartedAt = now();
  try {
    const response = await fetch(provider.tokenEndpoint, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: params.toString(),
    });
    if (!response.ok || response.redirected) {
      await discardBody(response);
      throw new Error('refused');
    }
    const tokens = oauthTokens(await readJson(response, { maxBytes: 128000 }), {
      provider,
      resource: c.endpoint,
      requestedScopes: old.scopes,
      exchangeStartedAt,
      durable: true,
    });
    // OAuth permits providers to leave an existing refresh token unchanged.
    if (!tokens.refreshToken) {
      tokens.refreshToken = old.refreshToken;
      tokens.refreshExpiresAt = old.refreshExpiresAt;
    }
    return tokens;
  } catch {
    throw new ConnectionError(
      'reconnect_required',
      'Connection renewal could not be confirmed. Connect again.',
    );
  }
}
