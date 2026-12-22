import { readResponseJson, ResponseLimitError } from '../http/response-body.ts';
import { CONNECTOR_REQUEST_TIMEOUT_MS } from './limits.ts';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request } from 'node:https';
import { Readable } from 'node:stream';

export class ConnectionError extends Error {
  declare code: string;
  declare authorizationOrigin?: string;
  declare authorizationFailure?: string;
  /** Set when the remote service answered with this HTTP status. */
  declare httpStatus?: number;
  constructor(code: string, message: string, { httpStatus }: { httpStatus?: number } = {}) {
    super(message);
    this.name = 'ConnectionError';
    this.code = code;
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
  }
}

// Resolve and pin the address used by the socket. Validation followed by a
// second DNS lookup would leave a DNS-rebinding window.
export function isPublicAddress(address: string) {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
      (a === 192 && b === 0 && c === 2) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (isIP(address) === 6) {
    // Only global unicast; exclude transition/documentation allocations too.
    const normalized = new URL(`https://[${address}]/`).hostname.slice(1, -1).toLowerCase();
    const first = parseInt(normalized.split(':')[0], 16),
      second = parseInt(normalized.split(':')[1] || '0', 16);
    return (
      first >= 0x2000 &&
      first <= 0x3fff &&
      !(first === 0x2001 && (second < 0x200 || second === 0xdb8)) &&
      first !== 0x2002 &&
      first !== 0x3fff
    );
  }
  return false;
}

export function publicEndpoint(value: unknown) {
  let url;
  try {
    if (typeof value !== 'string') throw new Error();
    url = new URL(value);
  } catch {
    throw new ConnectionError('invalid_endpoint', 'Enter a valid HTTPS endpoint.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (url.port && url.port !== '443') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    (isIP(host) && !isPublicAddress(host))
  )
    throw new ConnectionError(
      'invalid_endpoint',
      'Use a public HTTPS endpoint without credentials, query parameters or fragments.',
    );
  return url.href;
}

export async function guardedFetch(value: string | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(value);
  publicEndpoint(url.origin);
  if (url.username || url.password || url.hash)
    throw new ConnectionError('invalid_endpoint', 'Invalid remote URL.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  try {
    addresses = isIP(host)
      ? [{ address: host, family: isIP(host) }]
      : await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new ConnectionError('network_error', 'The remote service could not be resolved.');
  }
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address)))
    throw new ConnectionError(
      'invalid_endpoint',
      'Private and reserved network addresses are not allowed.',
    );
  const pinned = addresses[0];
  return new Promise((resolve, reject) => {
    const safeError = () =>
      new ConnectionError(
        'network_error',
        'The remote request failed or timed out. Its outcome may be unknown.',
      );
    const req = request(
      url,
      {
        method: init.method || 'GET',
        headers: Object.fromEntries(new Headers(init.headers)),
        agent: false,
        signal: init.signal ?? undefined,
        lookup: (_hostname, options, callback) =>
          options.all ? callback(null, [pinned]) : callback(null, pinned.address, pinned.family),
      },
      (res) => {
        if (res.statusCode === undefined || res.statusCode < 200 || res.statusCode > 599) {
          res.resume();
          reject(
            new ConnectionError('invalid_response', 'The service returned an invalid HTTP status.'),
          );
          return;
        }
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          req.destroy();
          reject(new ConnectionError('redirect_rejected', 'Remote redirects are not allowed.'));
          return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers))
          if (value !== undefined)
            headers.set(name, Array.isArray(value) ? value.join(', ') : value);
        const empty = [204, 205, 304].includes(res.statusCode);
        if (empty) res.resume();
        resolve(
          new Response(
            empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array<ArrayBuffer>>),
            { status: res.statusCode, headers },
          ),
        );
      },
    );
    req.on('error', () => reject(safeError()));
    // Absolute timeout includes the response body, even when a server trickles.
    const timer = setTimeout(() => req.destroy(safeError()), CONNECTOR_REQUEST_TIMEOUT_MS);
    timer.unref();
    req.on('close', () => clearTimeout(timer));
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

export async function readJson(response: Response, { maxBytes = 1_000_000 } = {}) {
  if (!response.body)
    throw new ConnectionError('invalid_response', 'The service returned an empty response.');
  try {
    return await readResponseJson(response, maxBytes);
  } catch (error) {
    if (error instanceof ResponseLimitError)
      throw new ConnectionError(
        'response_too_large',
        `The service response is too large (over ${maxBytes.toLocaleString('en-US')} bytes).`,
      );
    throw new ConnectionError('invalid_response', 'The service returned an invalid response.');
  }
}
