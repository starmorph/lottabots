import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { equal } from '../session.ts';

const header = 'x-render-bots-client-address',
  signature = 'x-render-bots-client-signature';
const sign = (secret: string, address: string) =>
  createHmac('sha256', secret).update(address).digest('hex');
function normalized(address: string) {
  if (address.startsWith('::ffff:') && isIP(address.slice(7)) === 4) return address.slice(7);
  return isIP(address) === 6 ? new URL(`http://[${address}]/`).hostname : address;
}
/** Walk from the trusted end of XFF; never select an attacker-supplied prefix.
 * Set hops only at an ingress that cannot be reached around those proxies.
 */
export function clientAddress(req: IncomingMessage, trustedProxyHops = 0) {
  const forwarded = req.headers['x-forwarded-for'];
  if (trustedProxyHops > 0 && typeof forwarded === 'string') {
    const chain = forwarded.split(',').map((value) => value.trim());
    const address = chain.at(-trustedProxyHops);
    if (address && isIP(address)) return normalized(address);
  }
  return normalized(req.socket.remoteAddress || 'unknown');
}
export function forwardClientAddress(
  req: IncomingMessage,
  headers: OutgoingHttpHeaders,
  secret: string,
  hops: number,
) {
  const address = clientAddress(req, hops);
  // Always overwrite user-controlled internal headers, even if Connection named them.
  headers[header] = address;
  headers[signature] = sign(secret, address);
}
export function verifiedClientAddress(req: IncomingMessage, secret?: string) {
  const address = req.headers[header],
    digest = req.headers[signature];
  if (
    secret &&
    typeof address === 'string' &&
    address.length <= 64 &&
    equal(digest, sign(secret, address))
  )
    return address;
  return clientAddress(req);
}
