import { createHash, randomUUID } from 'node:crypto';
import { compactDecrypt, decodeProtectedHeader, exportSPKI, generateKeyPair } from 'jose';
import type { OperatorSession } from '../runtime-types.ts';
import { fail, metadata, requestId } from '../credentials/validation.ts';

type Destination = 'vault' | 'credentials';
type Fields = Record<string, unknown>;
type Pending = { binding: string; key: CryptoKey; expires: number };

function invalid(): never {
  fail(
    'invalid_submission',
    'This secure form expired or changed. Refresh and enter the secret again.',
  );
}

// Validate and reconstruct in a fixed order. Native JSON encoders may reorder keys.
function target(destination: Destination, action: unknown, fields: Fields) {
  if (destination === 'vault' && action === 'save') {
    const { id, deferConnection } = fields;
    if (
      typeof id !== 'string' ||
      !/^[a-f0-9]{40}$/.test(id) ||
      (deferConnection !== undefined && typeof deferConnection !== 'boolean') ||
      Object.keys(fields).some((k) => k !== 'id' && k !== 'deferConnection')
    )
      invalid();
    return { id, ...(deferConnection === undefined ? {} : { deferConnection }) };
  }
  if (destination === 'credentials' && (action === 'create' || action === 'update')) {
    if (Object.keys(fields).some((k) => k !== 'requestId' && k !== 'credential')) invalid();
    return { requestId: requestId(fields.requestId), credential: metadata(fields.credential) };
  }
  return invalid();
}

// Owned by one coordinator. The authenticated operator and exact destination are
// bound to the single-use key. Only its random ID goes in the protected header.
export function secretSubmissions(now = Date.now) {
  const pending = new Map<string, Pending>();
  return async (
    session: OperatorSession,
    botId: string,
    destination: Destination,
    route: string,
    input: Fields,
  ) => {
    if (Object.hasOwn(input, 'value')) invalid();
    const issuing = route === 'challenge';
    const { action = route, encrypted, ...fields } = input;
    if (issuing ? Object.hasOwn(input, 'encrypted') : Object.hasOwn(input, 'action')) invalid();
    if (!issuing && !Object.hasOwn(input, 'encrypted') && route !== 'save' && route !== 'create') {
      return { payload: input };
    }
    const payload = target(destination, action, fields);
    const binding = createHash('sha256')
      .update(
        JSON.stringify([
          session.workspaceId,
          session.userId,
          session.authorizationVersion,
          session.id,
          botId,
          destination,
          action,
          payload,
        ]),
      )
      .digest('hex');
    if (issuing) {
      const { publicKey, privateKey } = await generateKeyPair('ECDH-ES', { crv: 'P-256' });
      const publicPem = await exportSPKI(publicKey);
      if (pending.size >= 64) invalid();
      const id = randomUUID();
      pending.set(id, { binding, key: privateKey, expires: now() + 60000 });
      setTimeout(() => pending.delete(id), 60000).unref();
      return { challenge: { id, publicPem } };
    }
    if (
      typeof encrypted !== 'string' ||
      encrypted.length > (destination === 'vault' ? 89000 : 8200)
    )
      invalid();
    try {
      const { kid, typ } = decodeProtectedHeader(encrypted);
      if (typeof kid !== 'string' || typ !== 'bot-secret+jwe') return invalid();
      const entry = pending.get(kid);
      if (!entry) return invalid();
      pending.delete(kid);
      if (entry.expires <= now() || entry.binding !== binding) return invalid();
      const { plaintext } = await compactDecrypt(encrypted, entry.key, {
        keyManagementAlgorithms: ['ECDH-ES'],
        contentEncryptionAlgorithms: ['A256GCM'],
      });
      try {
        return {
          payload: {
            ...payload,
            value: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plaintext),
          },
        };
      } finally {
        plaintext.fill(0);
      }
    } catch {
      return invalid();
    }
  };
}
