import { isRecord } from '../../shared/contracts/validation.ts';

const fields = new Set([
  'model',
  'messages',
  'max_tokens',
  'metadata',
  'stop_sequences',
  'stream',
  'system',
  'temperature',
  'thinking',
  'tool_choice',
  'tools',
  'top_k',
  'top_p',
  'output_config',
  'service_tier',
]);
const toolFields = new Set([
  'type',
  'name',
  'description',
  'input_schema',
  'cache_control',
  'strict',
]);
// Only syntax/streaming capabilities used by the local CLI. Never forward new
// provider execution capabilities just because a guest knows their beta name.
const localBetas = new Set([
  'claude-code-20250219',
  'interleaved-thinking-2025-05-14',
  'fine-grained-tool-streaming-2025-05-14',
]);

export function localAnthropicRequest(
  body: Record<string, unknown>,
  beta?: string,
): string | undefined {
  if (Object.keys(body).some((key) => !fields.has(key)))
    throw new Error('Coding requests must use local tools and inline context');
  if (
    body.tools !== undefined &&
    (!Array.isArray(body.tools) ||
      body.tools.some(
        (tool: unknown) =>
          !isRecord(tool) ||
          (tool.type !== undefined && tool.type !== 'custom') ||
          typeof tool.name !== 'string' ||
          !isRecord(tool.input_schema) ||
          Object.keys(tool).some((key) => !toolFields.has(key)),
      ))
  )
    throw new Error('Hosted tools are unavailable for sandbox coding agents');
  const requested =
    beta
      ?.split(',')
      .map((value) => value.trim())
      .filter(Boolean) ?? [];
  if (requested.some((value) => !localBetas.has(value)))
    throw new Error('Unsupported coding model beta capability');
  return requested.length ? [...new Set(requested)].join(',') : undefined;
}
