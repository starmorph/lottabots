import { readBytes } from '../http/response-body.ts';
import { deploymentModel, providerEnvironment } from '../providers/configuration.ts';
import { normalizeModelSelection } from '../../shared/contracts/model-settings.ts';
import { createModelCredentials, validateModelAuthConfig } from '../providers/credentials.ts';
import type { Credentials } from '../providers/workload-identity.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import type { CodingAgent } from '../../shared/contracts/coding.ts';
import { localAnthropicRequest } from './local-request.ts';

export type ModelReply = { status: number; contentType: string; body: string };
export type ModelRequest = { id: number; path: string; body: string; beta?: string };
const MAX_BYTES = 8_000_000;
export function modelRequest(value: unknown): ModelRequest {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.id) ||
    typeof value.id !== 'number' ||
    value.id < 1 ||
    value.id > 100 ||
    typeof value.path !== 'string' ||
    typeof value.body !== 'string' ||
    Buffer.byteLength(value.body) > 4_000_000 ||
    (value.beta !== undefined &&
      (typeof value.beta !== 'string' || !/^[a-zA-Z0-9,._ -]{0,2000}$/.test(value.beta)))
  )
    throw new Error('Invalid coding model request');
  return {
    id: value.id,
    path: value.path,
    body: value.body,
    ...(typeof value.beta === 'string' ? { beta: value.beta } : {}),
  };
}
/** Only this trusted Workflow module reads OIDC files or obtains model tokens.
 * Guests choose neither the destination host, authentication nor the model.
 * Responses are buffered and bounded; headers and upstream errors never cross.
 */
export function codingModelGateway({
  agent,
  authorize,
  env = process.env,
  credentials,
  selection,
  fetch: request = globalThis.fetch,
}: {
  agent: CodingAgent;
  authorize: () => Promise<unknown>;
  env?: NodeJS.ProcessEnv;
  credentials?: Credentials;
  selection?: {
    provider: string;
    model: string;
    intensity?: import('../../shared/contracts/model-options.ts').ModelIntensity;
  };
  fetch?: typeof fetch;
}) {
  if (agent === 'builtin') throw new Error('Use the shared coding model gateway');
  const provider = agent === 'codex' ? 'openai' : 'anthropic';
  const selected = selection
    ? normalizeModelSelection({
        provider: selection.provider,
        model: selection.model,
        intensity: selection.intensity,
      })
    : deploymentModel(env);
  if (selected.provider !== provider)
    throw new Error('Coding agent requires a matching task model provider');
  env = providerEnvironment(provider, env);
  const config = validateModelAuthConfig(env);
  if (config.provider !== provider || config.mode !== 'workload-identity')
    throw new Error(
      'Coding agents require the matching provider’s workload identity configuration',
    );
  const auth = credentials ?? createModelCredentials({ env });
  const model = selected.model;
  let count = 0;
  const seen = new Set<number>();
  return {
    model,
    async request(raw: unknown): Promise<ModelReply> {
      const input = modelRequest(raw);
      if (seen.has(input.id) || ++count > 100)
        throw new Error('Coding model request was repeated or exceeded its budget');
      seen.add(input.id);
      const allowed =
        provider === 'openai'
          ? ['/v1/responses', '/v1/responses/compact']
          : ['/v1/messages', '/v1/messages/count_tokens'];
      if (!allowed.includes(input.path)) throw new Error('Unsupported coding model endpoint');
      const body: unknown = JSON.parse(input.body);
      if (!isRecord(body)) throw new Error('Invalid coding model body');
      const beta = provider === 'anthropic' ? localAnthropicRequest(body, input.beta) : undefined;
      // Constrain nested agents to the operator-selected model and local tool loop.
      body.model = model;
      // Effort is a generation option; compaction and token counting have separate schemas.
      if (
        selected.intensity !== undefined &&
        ['/v1/responses', '/v1/messages'].includes(input.path)
      ) {
        if (provider === 'openai')
          body.reasoning = {
            ...(isRecord(body.reasoning) ? body.reasoning : {}),
            effort: selected.intensity,
          };
        else {
          body.output_config = {
            ...(isRecord(body.output_config) ? body.output_config : {}),
            effort: selected.intensity,
          };
          body.thinking = { type: 'adaptive' };
        }
      }
      if (provider === 'openai') {
        if (input.path === '/v1/responses') body.store = false;
        if (
          body.background === true ||
          body.previous_response_id !== undefined ||
          (Array.isArray(body.tools) &&
            body.tools.some(
              (tool) => !isRecord(tool) || !['function', 'custom'].includes(String(tool.type)),
            ))
        )
          throw new Error('Coding requests must use local tools and inline context');
      }
      await authorize();
      const headers = await auth.getHeaders();
      await authorize();
      let response: Response;
      try {
        response = await request(
          `https://${provider === 'openai' ? 'api.openai.com' : 'api.anthropic.com'}${input.path}`,
          {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(180_000),
            headers: {
              'Content-Type': 'application/json',
              ...headers,
              ...(provider === 'anthropic'
                ? {
                    'anthropic-version': '2023-06-01',
                    ...(beta ? { 'anthropic-beta': beta } : {}),
                  }
                : {}),
            },
            body: JSON.stringify(body),
          },
        );
      } catch {
        throw new Error('Coding model request outcome is unknown; it was not retried');
      }
      if (!response.ok) {
        if (response.status === 401) auth.invalidate();
        await response.body?.cancel();
        throw new Error(`Coding model returned HTTP ${response.status}; no retry was made`);
      }
      const bytes = await readBytes(response, MAX_BYTES);
      await authorize();
      return {
        status: response.status,
        contentType: response.headers.get('content-type')?.includes('text/event-stream')
          ? 'text/event-stream'
          : 'application/json',
        body: bytes.toString('utf8'),
      };
    },
  };
}
