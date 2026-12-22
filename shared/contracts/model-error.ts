import { record } from './validation.ts';
export type ModelErrorDetails = {
  providerCode?: string;
  providerType?: string;
  parameter?: string;
  reason?: string;
};
const quotaCodes = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_usage_limit_exceeded',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
]);
/** Match structured billing errors only; provider prose may echo user input. */
export function modelQuotaExceeded(value: unknown): boolean {
  const error = record(record(value).error ?? value);
  return (
    error.type === 'insufficient_quota' ||
    (typeof error.code === 'string' && quotaCodes.has(error.code))
  );
}
// Provider bodies may echo prompts. Retain only known codes and schema paths.
const codes = new Set([
  ...quotaCodes,
  'invalid_request_error',
  'invalid_function_parameters',
  'invalid_value',
  'invalid_parameter',
  'unknown_parameter',
  'missing_required_parameter',
  'unsupported_parameter',
  'unsupported_value',
  'context_length_exceeded',
  'image_parse_error',
  'invalid_image',
  'invalid_image_format',
  'invalid_image_url',
  'invalid_base64_image',
  'invalid_api_key',
  'model_not_found',
  'rate_limit_exceeded',
  'insufficient_quota',
  'server_error',
  'overloaded_error',
  'permission_error',
  'authentication_error',
  'not_found_error',
  'request_too_large',
]);
const fields = new Set(
  'input output content type role id call_id name arguments action actions pending_safety_checks acknowledged_safety_checks image_url file_id detail status text summary encrypted_content previous_response_id model tools tool_choice parallel_tool_calls max_output_tokens max_tokens truncation store include reasoning effort function parameters properties required additionalProperties stream messages'.split(
    ' ',
  ),
);
export function modelErrorDetails(value: unknown): ModelErrorDetails {
  const error = record(record(value).error ?? value);
  const result: ModelErrorDetails = {};
  for (const [source, key] of [
    ['code', 'providerCode'],
    ['type', 'providerType'],
  ] as const)
    if (typeof error[source] === 'string' && codes.has(error[source])) result[key] = error[source];
  const param = error.param;
  if (
    typeof param === 'string' &&
    param.length <= 160 &&
    /^[a-z_]+(?:\[\d{1,4}\]|\.[a-z_]+|\.\d{1,4})*$/.test(param) &&
    param.match(/[a-z_]+/g)!.every((field) => fields.has(field))
  )
    result.parameter = param;
  // Map validation prose to fixed labels; never return the prose or its values.
  const message = typeof error.message === 'string' ? error.message.slice(0, 2000) : '';
  for (const [pattern, reason] of [
    [
      /invalid schema for (?:function|tool)|invalid (?:function|tool) schema/i,
      'invalid_tool_schema',
    ],
    [
      /Computer output cannot be provided together with more than one image input/i,
      'duplicate_computer_images',
    ],
    [/(?:data policy|privacy settings|data retention)/i, 'route_privacy'],
    [/no endpoints.*(?:parameters|tool use)/i, 'route_parameters'],
    [/no endpoints/i, 'route_unavailable'],
    [/unknown parameter/i, 'unknown_parameter'],
    [/missing required parameter/i, 'missing_required_parameter'],
    [/not supported|unsupported/i, 'unsupported_value'],
    [/No tool (?:output|call)|tool.*not found/i, 'tool_pairing'],
    [/reasoning.*(?:missing|required)|(?:missing|required).*reasoning/i, 'missing_reasoning'],
    [/invalid.*image|image.*invalid/i, 'invalid_image'],
    [/Invalid (?:value|parameter)/i, 'invalid_value'],
  ] as [RegExp, string][])
    if (pattern.test(message)) {
      result.reason = reason;
      break;
    }
  return result;
}
