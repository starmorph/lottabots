import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelCredentials, validateModelAuthConfig } from '../src/providers/credentials.ts';
import { providerEnvironment } from '../src/providers/configuration.ts';
import { authenticatedModelFetch } from '../src/providers/model.ts';
import { modelRequest } from '../src/agent/model.ts';
import { ModelRequestError } from '../src/providers/model-failure.ts';

test('hosted Anthropic key mode is explicit and injects the key only at the trusted transport', async () => {
  const env = providerEnvironment('anthropic', {
    RENDER: 'true',
    MODEL_PROVIDER: 'openai',
    MODEL_AUTH_MODE: 'workload-identity',
    ANTHROPIC_AUTH_MODE: 'api-key',
    ANTHROPIC_API_KEY: 'fixture-private-key',
  });
  assert.deepEqual(validateModelAuthConfig(env), { provider: 'anthropic', mode: 'api-key' });
  const credentials = createModelCredentials({ env, fetch: async () => assert.fail('No token exchange') });
  const transport = authenticatedModelFetch({
    provider: 'anthropic', credentials,
    fetch: async (url, init) => {
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('x-api-key'), 'fixture-private-key');
      assert.equal(headers.get('authorization'), null);
      assert.equal(init?.body, '{"messages":[]}');
      return Response.json({ ok: true });
    },
  });
  await transport('https://api.anthropic.com/v1/messages', {
    method: 'POST', body: '{"messages":[]}', headers: { Authorization: 'sdk-placeholder' },
  });
  assert.throws(() => validateModelAuthConfig({ ...env, ANTHROPIC_API_KEY: '' }), /ANTHROPIC_API_KEY/);
  assert.throws(() => validateModelAuthConfig({ ...env, MODEL_AUTH_MODE: undefined }), /incomplete/);
  assert.throws(() => validateModelAuthConfig({ ...env, ANTHROPIC_FEDERATION_RULE_ID: 'existing-rule' }), /fallback/);
});

test('missing worker credentials produce a sanitized model configuration failure', async () => {
  const original = process.env;
  process.env = { RENDER: 'true', MODEL_PROVIDER: 'anthropic' };
  try {
    await assert.rejects(modelRequest([], {}), error => {
      assert.ok(error instanceof ModelRequestError);
      assert.equal(error.kind, 'configuration');
      assert.match(error.message, /not configured on the trusted worker/);
      assert.equal(error.cause, undefined);
      return true;
    });
  } finally {
    process.env = original;
  }
});
