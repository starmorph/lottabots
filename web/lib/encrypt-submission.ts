import { CompactEncrypt, importSPKI } from 'jose';
import { record } from '../../shared/contracts/validation.ts';

// Only the resulting JWE crosses the HTTP boundary. No plaintext fallback.
export async function encryptSubmission(
  key: string,
  challenge: unknown,
  typ: 'provider-key+jwe' | 'bot-secret+jwe',
) {
  const { publicPem, id } = record(challenge);
  if (
    typeof id !== 'string' ||
    !/^[-a-f0-9]{36}$/.test(id) ||
    typeof publicPem !== 'string' ||
    publicPem.length > 1024
  )
    throw Error('Refresh the secure form and try again.');
  const publicKey = await importSPKI(publicPem, 'ECDH-ES');
  const bytes = new TextEncoder().encode(key);
  try {
    return await new CompactEncrypt(bytes)
      .setProtectedHeader({ alg: 'ECDH-ES', enc: 'A256GCM', typ, kid: id })
      .encrypt(publicKey);
  } finally {
    bytes.fill(0);
  }
}
