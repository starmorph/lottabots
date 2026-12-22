import { record, isInteger } from '../../shared/contracts/validation.ts';
export type CredentialOptions = {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  readToken?: (path: string) => Promise<string>;
  now?: () => number;
};
export type Credentials = {
  getHeaders: () => Promise<Record<string, string>>;
  invalidate: () => void;
};
type FederationOptions = Omit<CredentialOptions, 'env'> & {
  tokenFile: string;
  endpoint: string;
  payload: (assertion: string) => unknown;
};
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { readJson } from '../connections/http.ts';

const MAX_TOKEN_BYTES = 64 * 1024;

export async function readIdentityToken(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('Identity token must be a regular file.');
    const buffer = Buffer.alloc(MAX_TOKEN_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > MAX_TOKEN_BYTES) throw new Error('Oversized identity token.');
    return buffer.subarray(0, size).toString('utf8').trim();
  } finally {
    await file.close();
  }
}

// In-memory credentials only. Reopen projected files at every refresh.
export function createFederatedCredentials({
  tokenFile,
  endpoint,
  payload,
  fetch: request = globalThis.fetch,
  readToken = readIdentityToken,
  now = Date.now,
}: FederationOptions) {
  let cached: { token: string; refreshAt: number } | null = null,
    pending: Promise<{ token: string; refreshAt: number }> | null = null,
    generation = 0;

  async function exchange() {
    const version = generation;
    const started = now();
    try {
      const assertion = (await readToken(tokenFile)).trim();
      if (!assertion || Buffer.byteLength(assertion) > MAX_TOKEN_BYTES || /\s/.test(assertion))
        throw new Error('Invalid identity token.');
      const response = await request(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload(assertion)),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Exchange rejected.');
      }
      const result = record(await readJson(response, { maxBytes: MAX_TOKEN_BYTES }));
      if (
        (typeof result.token_type === 'string' ? result.token_type.toLowerCase() : undefined) !==
          'bearer' ||
        typeof result.access_token !== 'string' ||
        !/^[\x21-\x7e]+$/.test(result.access_token) ||
        !isInteger(result.expires_in) ||
        result.expires_in <= 0 ||
        result.expires_in > 86400
      )
        throw new Error('Invalid token response.');
      const lifetime = result.expires_in * 1000;
      const refreshAt = started + lifetime - Math.min(30_000, lifetime / 10);
      if (refreshAt <= now() || generation !== version) throw new Error('Expired exchange.');
      cached = { token: result.access_token, refreshAt };
      return cached;
    } catch {
      // Never retain upstream error bodies, token values, filesystem paths or
      // fetch causes in errors that can reach Workflow traces or chat activity.
      throw new Error(
        'Model workload identity exchange failed; check federation configuration and platform identity availability.',
      );
    }
  }

  return {
    async getHeaders() {
      let credential = cached;
      if (!cached || now() >= cached.refreshAt) {
        cached = null;
        pending ||= exchange().finally(() => {
          pending = null;
        });
        credential = await pending;
      }
      return { Authorization: `Bearer ${credential!.token}` };
    },
    invalidate() {
      generation++;
      cached = null;
    },
  };
}
