import type { CredentialOptions } from './workload-identity.ts';
import { record, isInteger } from '../../shared/contracts/validation.ts';
import { readIdentityToken } from './workload-identity.ts';
import { createModelCredentials } from './credentials.ts';

// Exchange through the production credential adapter, but never return headers
// or tokens. This verifies federation only, without allocating a sandbox or
// invoking a model. Discard the in-memory credential after the probe.
export async function verifyOpenAIIdentity({
  env = process.env,
  fetch,
  readToken,
  now,
}: CredentialOptions = {}) {
  let credentials;
  try {
    if (env.MODEL_PROVIDER !== 'openai') throw new Error();
    credentials = createModelCredentials({ env, fetch, readToken, now });
    await credentials.getHeaders();
    return { ok: true, provider: 'openai' };
  } catch {
    throw new Error(
      'OpenAI identity verification failed; check provider and service-account mapping.',
    );
  } finally {
    credentials?.invalidate();
  }
}

// Setup diagnostics only. Decoding claims does NOT verify their signature and
// must never authorize work. The provider verifies the projected JWT during exchange.
// Only these three non-secret claims may leave the trusted Workflow process.
export async function inspectProjectedIdentity({
  expectedIssuer,
  provider = 'openai',
  env = process.env,
  readToken = readIdentityToken,
  now = Date.now,
}: CredentialOptions & { expectedIssuer?: string; provider?: 'openai' | 'anthropic' } = {}) {
  try {
    if (!/^https:\/\/oidc\.render\.com\/tea-[a-z0-9]+$/.test(expectedIssuer || ''))
      throw new Error();
    const path =
      provider === 'openai' ? env.OPENAI_IDENTITY_TOKEN_FILE : env.ANTHROPIC_IDENTITY_TOKEN_FILE;
    if (!path) throw new Error();
    const token = await readToken(path);
    if (typeof token !== 'string' || token.length > 65536) throw new Error();
    const pieces = token.trim().split('.');
    if (pieces.length !== 3 || pieces.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) throw new Error();
    const claims = record(JSON.parse(Buffer.from(pieces[1], 'base64url').toString('utf8')));
    if (
      claims.iss !== expectedIssuer ||
      claims.aud !== (provider === 'openai' ? 'api.openai.com' : 'api.anthropic.com') ||
      typeof claims.sub !== 'string' ||
      !/^[\x21-\x7e]{1,1024}$/.test(claims.sub) ||
      !isInteger(claims.exp) ||
      claims.exp * 1000 <= now()
    )
      throw new Error();
    return { iss: claims.iss, aud: claims.aud, sub: claims.sub };
  } catch {
    throw new Error('Projected provider identity is unavailable or has unexpected claims.');
  }
}
