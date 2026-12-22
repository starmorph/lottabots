import { headerTemplate } from '../../shared/contracts/bot-credentials.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import type { SecretSpec } from '../../shared/contracts/vault.ts';
import { metadata, fail, secret } from '../credentials/validation.ts';
export function secretSpec(input: unknown, id: string): SecretSpec {
  if (
    !isRecord(input) ||
    Object.keys(input).some(
      (k) =>
        ![
          'name',
          'purpose',
          'kind',
          'domain',
          'methods',
          'paths',
          'header',
          'bearer',
          'scheme',
        ].includes(k),
    ) ||
    typeof input.name !== 'string' ||
    !input.name.trim() ||
    input.name.length > 80 ||
    typeof input.purpose !== 'string' ||
    !input.purpose.trim() ||
    input.purpose.length > 500 ||
    !['text', 'http-header'].includes(String(input.kind))
  )
    fail('invalid_secret_request', 'Enter a name, purpose and secret type.');
  if (input.kind === 'text') {
    if (['domain', 'methods', 'paths', 'header', 'bearer', 'scheme'].some((k) => input[k] != null))
      fail('invalid_secret_request', 'Text secrets cannot grant HTTP access.');
    return { name: input.name.trim(), purpose: input.purpose.trim(), kind: 'text' };
  }
  if (input.scheme == null && typeof input.bearer !== 'boolean')
    fail('invalid_secret_request', 'Choose a header format.');
  const access = metadata({
    id: `vault-${id}`,
    domain: input.domain,
    methods: input.methods,
    paths: input.paths,
    enabled: true,
    injection: {
      type: 'header',
      name: input.header,
      template: secretHeaderTemplate(input.scheme ?? (input.bearer ? 'bearer' : 'raw')),
    },
  });
  // An explicit empty paths array means all paths on the exact reviewed host.
  // Missing paths still fail metadata validation; methods must remain explicit.
  if (!access.methods.length) fail('invalid_secret_request', 'Choose explicit HTTP methods.');
  return { name: input.name.trim(), purpose: input.purpose.trim(), kind: 'http-header', access };
}
export function secretValue(value: unknown, spec: SecretSpec): string {
  if (spec.kind === 'http-header') return secret(value);
  if (
    typeof value !== 'string' ||
    !value ||
    Buffer.byteLength(value) > 65536 ||
    value.includes('\0')
  )
    fail('invalid_secret', 'Enter a secret of at most 64 KiB.');
  return value;
}

export function secretHeaderTemplate(scheme: unknown): string {
  try {
    return headerTemplate(scheme);
  } catch {
    return fail('invalid_scheme', 'Choose a supported HTTP authentication scheme.');
  }
}
