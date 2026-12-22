import { compactDecrypt, exportSPKI, generateKeyPair } from 'jose';
import { randomUUID, createHash } from 'node:crypto';
import type { Authorization } from '../tenancy/capability.ts';

// Keep just one short-lived private key in the installation owner process.
// Replacing a challenge invalidates the previous form, including across restart.
export function keySubmission(now = Date.now) {
  let pending: { id: string; binding: string; expires: number; privateKey: CryptoKey } | undefined;
  const bind = (owner: Authorization, session: string, provider: string, revision: string) =>
    createHash('sha256')
      .update(
        JSON.stringify([
          owner.workspaceId,
          owner.userId,
          owner.authorizationVersion,
          session,
          provider,
          revision,
        ]),
      )
      .digest('hex');
  return {
    async issue(owner: Authorization, session: string, provider: string, revision: string) {
      const { publicKey, privateKey } = await generateKeyPair('ECDH-ES', { crv: 'P-256' });
      const id = randomUUID();
      const publicPem = await exportSPKI(publicKey);
      pending = {
        id,
        privateKey,
        binding: bind(owner, session, provider, revision),
        expires: now() + 60000,
      };
      const timer = setTimeout(() => {
        if (pending?.id === id) pending = undefined;
      }, 60000);
      timer.unref();
      return { id, publicPem };
    },
    async open(
      owner: Authorization,
      session: string,
      provider: string,
      revision: string,
      encrypted: unknown,
    ) {
      const active = pending;
      pending = undefined;
      if (
        !active ||
        now() >= active.expires ||
        active.binding !== bind(owner, session, provider, revision) ||
        typeof encrypted !== 'string' ||
        encrypted.length > 4096
      )
        throw Error('Invalid provider submission');
      const { plaintext, protectedHeader } = await compactDecrypt(encrypted, active.privateKey, {
        keyManagementAlgorithms: ['ECDH-ES'],
        contentEncryptionAlgorithms: ['A256GCM'],
      });
      try {
        if (protectedHeader.kid !== active.id || protectedHeader.typ !== 'provider-key+jwe')
          throw Error('Invalid provider submission');
        return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
      } finally {
        plaintext.fill(0);
      }
    },
  };
}
