import { HEADER_SCHEMES, headerTemplate } from '../../shared/contracts/bot-credentials.ts';
import { isIP } from 'node:net';
import { isRecord } from '../../shared/contracts/validation.ts';
import type { CredentialMetadata } from '../../shared/contracts/bot-credentials.ts';
export class CredentialError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
export function fail(code: string, message: string): never {
  throw new CredentialError(code, message);
}
export function groupId(value: unknown): string {
  if (typeof value !== 'string' || !/^sbg-[0-9a-v]{20}$/.test(value))
    fail('invalid_group', 'Invalid sandbox group.');
  return value;
}
export function ownerId(value: unknown): string {
  if (typeof value !== 'string' || !/^tea-[0-9a-v]{20}$/.test(value))
    fail('setup_required', 'Configure the Render workspace for credential brokering.');
  return value;
}
export function credentialId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9._~-]{1,100}$/.test(value) ||
    ['.', '..'].includes(value) ||
    value.startsWith('rnd-')
  )
    fail(
      'invalid_credential',
      'Use a credential name containing letters, numbers, dots, underscores or hyphens.',
    );
  return value;
}
function strings(value: unknown, max: number): string[] {
  if (
    !Array.isArray(value) ||
    value.length > max ||
    !value.every((s: unknown) => typeof s === 'string')
  )
    fail('invalid_credential', 'Invalid credential restrictions.');
  return value;
}
/** Deliberately small alpha surface: exact public hosts/paths and header injection. */
export function metadata(value: unknown): CredentialMetadata {
  if (!isRecord(value)) fail('invalid_credential', 'Invalid credential configuration.');
  const id = credentialId(value.id);
  const domain = typeof value.domain === 'string' ? value.domain.toLowerCase() : '';
  if (
    domain.length > 253 ||
    isIP(domain) ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) ||
    /\.(local|internal|localhost|test|invalid|example)$/.test(domain)
  )
    fail('invalid_credential', 'Enter an exact public API hostname.');
  const methods = strings(value.methods, 7).map((s) => s.toUpperCase());
  if (
    methods.some((s) => !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(s))
  )
    fail('invalid_credential', 'Invalid HTTP method.');
  const paths = strings(value.paths, 50);
  if (
    paths.some(
      (s) =>
        s.length > 2048 ||
        !s.startsWith('/') ||
        /[?#%*\\\s]/.test(s) ||
        s.split('').some((c) => c.charCodeAt(0) < 32) ||
        s.split('/').some((part) => part === '..' || part === '.'),
    )
  )
    fail('invalid_credential', 'Paths must be exact absolute paths without queries or wildcards.');
  const injection = value.injection;
  if (
    !isRecord(injection) ||
    injection.type !== 'header' ||
    typeof injection.name !== 'string' ||
    !/^[A-Za-z][A-Za-z0-9-]{0,99}$/.test(injection.name) ||
    /^(host|connection|content-length|transfer-encoding|proxy-.*|forwarded|x-forwarded-.*|upgrade|te|trailer)$/i.test(
      injection.name,
    )
  )
    fail('invalid_credential', 'Choose a credential header such as Authorization or X-Api-Key.');
  // No arbitrary literals: metadata must not become another place to put secrets.
  if (
    injection.template !== undefined &&
    (typeof injection.template !== 'string' ||
      !HEADER_SCHEMES.map(headerTemplate).includes(injection.template))
  )
    fail('invalid_credential', 'Choose a supported HTTP authentication scheme.');
  if (typeof value.enabled !== 'boolean')
    fail('invalid_credential', 'Choose whether the credential is enabled.');
  return {
    id,
    domain,
    enabled: value.enabled,
    methods: [...new Set(methods)],
    paths: [...new Set(paths)],
    injection: {
      type: 'header',
      name: injection.name,
      ...(injection.template === undefined ? {} : { template: injection.template }),
    },
  };
}
export function secret(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    Buffer.byteLength(value) > 5120 ||
    value.split('').some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    fail('invalid_secret', 'Enter a secret of at most 5 KiB without control characters.');
  return value;
}
export function requestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(value))
    fail('invalid_request', 'A stable request ID is required.');
  return value;
}
