import { isRecord, record } from '../shared/contracts/validation.ts';
import type { ToolRequest } from '../shared/contracts/model.ts';

/** Primitive checks at HTTP/worker boundaries; domain validators retain their limits. */
export function stringValue(value: unknown, label = 'Value'): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  return value;
}
export function optionalString(value: unknown, label = 'Value'): string | undefined {
  return value === undefined ? undefined : stringValue(value, label);
}
export function optionalNumber(value: unknown, label = 'Value'): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number') throw new Error(`${label} must be a number`);
  return value;
}
export function objectValue(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('An object is required');
  return value;
}
export function workerInput(
  value: unknown,
): Record<string, unknown> & { attemptId?: string; executionId?: string; epoch?: number } {
  const input = record(value);
  return {
    ...input,
    attemptId: optionalString(input.attemptId, 'Attempt ID'),
    executionId: optionalString(input.executionId, 'Execution ID'),
    epoch: optionalNumber(input.epoch, 'Epoch'),
  };
}
export function toolInput(value: unknown): ToolRequest & ReturnType<typeof workerInput> {
  const input = workerInput(value);
  return {
    ...input,
    name: stringValue(input.name, 'Tool name'),
    callId: stringValue(input.callId, 'Tool call ID'),
    args: input.args === undefined ? {} : objectValue(input.args),
  };
}

/** Retain the existing bounded display conversion for non-structural values. */
export function displayText(value: unknown): string {
  // oxlint-disable-next-line typescript/no-base-to-string -- Preserve legacy String() display semantics; callers apply output limits.
  return String(value);
}
