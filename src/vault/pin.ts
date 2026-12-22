import { createHmac, type X509Certificate } from 'node:crypto';
import { connect } from 'node:tls';

// The initial handshake carries no application data or credentials. Authenticate
// the presented public key before using the certificate as a TLS trust anchor.
export function pinnedCertificate(cert: X509Certificate, pin: string) {
  const key = cert.publicKey.export({ type: 'spki', format: 'der' });
  const digest = createHmac('sha256', pin).update(key).digest('hex');
  if (
    pin.length < 32 ||
    !cert.verify(cert.publicKey) ||
    !cert.subjectAltName
      ?.split(', ')
      .includes('DNS:' + digest.slice(0, 32) + '.' + digest.slice(32) + '.invalid')
  )
    throw Error('Vault identity unavailable');
  return cert.toString();
}
export async function discoverCertificate(address: string, pin: string) {
  const url = new URL(address);
  return new Promise<string>((resolve, reject) => {
    const socket = connect({
      host: url.hostname,
      port: Number(url.port || 443),
      servername: 'render-bots-vault',
      rejectUnauthorized: false,
    });
    const deadline = setTimeout(() => socket.destroy(), 5000);
    socket.once('close', () => clearTimeout(deadline));
    const fail = () => reject(Error('Vault identity unavailable'));
    socket.once('error', fail);
    socket.once('close', fail);
    socket.once('secureConnect', () => {
      try {
        const cert = socket.getPeerX509Certificate();
        if (!cert) throw Error();
        resolve(pinnedCertificate(cert, pin));
      } catch {
        fail();
      } finally {
        socket.destroy();
      }
    });
  });
}
