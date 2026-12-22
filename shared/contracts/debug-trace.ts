import { isModelProvider } from './model-settings.ts';
import { record, isInteger } from './validation.ts';
import type { ModelErrorDetails } from './model-error.ts';
export type DebugTrace = ModelErrorDetails & {
  phase: string;
  state: string;
  reason?: string;
  code?: string;
  operation?: string;
  turn?: number;
  durationMs?: number;
  inputItems?: number;
  httpStatus?: number;
  provider?: string;
  requestId?: string;
};
import { modelErrorDetails } from './model-error.ts';
const phases = new Set(['model', 'tool', 'observation', 'attachment', 'task']);
const states = new Set(['started', 'completed', 'failed']);
const codes = new Set([
  'model_rejected',
  'model_auth',
  'model_rate_limit',
  'model_unavailable',
  'model_transport',
  'model_incomplete',
  'model_output_limit',
  'model_content_filter',
  'model_stream',
  'model_quota',
  'model_parse',
  'model_callback',
  'model_context_limit',
  'model_timeout',
  'operation_unconfirmed',
]);
/** Only structural diagnostics cross the worker boundary. Never retain raw errors. */
export function debugTrace(value: unknown = {}): DebugTrace {
  const input = record(value);
  if (
    typeof input.phase !== 'string' ||
    !phases.has(input.phase) ||
    typeof input.state !== 'string' ||
    !states.has(input.state)
  )
    throw new Error('Invalid debug trace');
  const trace: DebugTrace = {
    phase: input.phase,
    state: input.state,
    ...modelErrorDetails({
      code: input.providerCode,
      type: input.providerType,
      param: input.parameter,
    }),
  };
  if (
    typeof input.reason === 'string' &&
    [
      'invalid_tool_schema',
      'duplicate_computer_images',
      'route_privacy',
      'route_parameters',
      'route_unavailable',
      'unknown_parameter',
      'missing_required_parameter',
      'unsupported_value',
      'tool_pairing',
      'missing_reasoning',
      'invalid_image',
      'invalid_value',
    ].includes(input.reason)
  )
    trace.reason = input.reason;
  if (typeof input.code === 'string' && codes.has(input.code)) trace.code = input.code;
  if (
    typeof input.operation === 'string' &&
    /^(model|tool|observation|attachment):\d{1,3}(?::\d{1,3})?$/.test(input.operation)
  )
    trace.operation = input.operation;
  for (const key of ['turn', 'durationMs', 'inputItems'] as const)
    if (isInteger(input[key]) && input[key] >= 0 && input[key] <= 10_000_000)
      trace[key] = input[key];
  if (isInteger(input.httpStatus) && input.httpStatus >= 400 && input.httpStatus <= 599)
    trace.httpStatus = input.httpStatus;
  if (isModelProvider(input.provider)) trace.provider = input.provider;
  if (
    typeof input.requestId === 'string' &&
    /^(req_|req-)[a-zA-Z0-9_-]{1,120}$/.test(input.requestId)
  )
    trace.requestId = input.requestId;
  return trace;
}
export function pendingOperationKind(pending: unknown) {
  return typeof pending === 'string' && phases.has(pending.split(':')[0])
    ? pending.split(':')[0]
    : undefined;
}
