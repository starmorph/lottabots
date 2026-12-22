import { isJsonValue, record } from '../../shared/contracts/validation.ts';
import { ConnectionError } from './http.ts';
import type { ConnectorResult, ToolMetadata } from './types.ts';
export function fail(code: string, message: string): never {
  throw new ConnectionError(code, message);
}
export const safeTool = ({
  name,
  description,
  inputSchema,
  outputSchema,
  effect,
}: ToolMetadata): ToolMetadata => ({
  name,
  description,
  inputSchema,
  ...(outputSchema ? { outputSchema } : {}),
  effect,
});
export function redactedTool(value: unknown): ToolMetadata {
  const tool = record(value);
  if (
    typeof tool.name !== 'string' ||
    typeof tool.description !== 'string' ||
    (tool.effect !== 'read' && tool.effect !== 'write') ||
    !isJsonValue(tool.inputSchema) ||
    (tool.outputSchema !== undefined && !isJsonValue(tool.outputSchema))
  )
    fail('invalid_tools', 'Invalid redacted tool metadata.');
  return {
    name: tool.name,
    description: tool.description,
    effect: tool.effect,
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
  };
}
export function redactedResult(value: unknown): ConnectorResult {
  const result = record(value);
  if (
    typeof result.isError !== 'boolean' ||
    !Array.isArray(result.content) ||
    (result.structuredContent !== undefined && !isJsonValue(result.structuredContent))
  )
    fail('invalid_result', 'Invalid redacted connector result.');
  const content = result.content.map((value: unknown): ConnectorResult['content'][number] => {
    const block = record(value);
    if (block.type !== 'text' || typeof block.text !== 'string')
      fail('invalid_result', 'Invalid redacted connector content.');
    return { type: block.type, text: block.text };
  });
  return {
    isError: result.isError,
    content,
    ...(result.structuredContent !== undefined
      ? { structuredContent: result.structuredContent }
      : {}),
  };
}
export const canonical = (value: unknown) =>
  JSON.stringify(value, (_key: string, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, record(v)[k]]),
        )
      : v,
  );

/** Trusted backend only. No method returns credentials to the caller. Durable
 * metadata goes through the repository's strict projection; sessions stay here.
 */
