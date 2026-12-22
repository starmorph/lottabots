import { isModelProvider } from '../../shared/contracts/model-settings.ts';
import type { UsageReport } from '../../shared/contracts/model.ts';
import { record } from '../../shared/contracts/validation.ts';
import { modelQuotaExceeded } from '../../shared/contracts/model-error.ts';

export type ModelFailureKind =
  | 'configuration'
  | 'http'
  | 'quota'
  | 'transport'
  | 'timeout'
  | 'output_limit'
  | 'context_limit'
  | 'content_filter'
  | 'stream'
  | 'parse'
  | 'callback';
const messages: Record<ModelFailureKind, string> = {
  configuration:
    'The selected model provider is not configured on the trusted worker. Configure its authentication before trying again.',
  http: 'The model provider rejected or could not serve the request.',
  quota:
    'The model provider’s API quota is exhausted or a spending limit was reached. Check API billing and usage limits before trying again.',
  transport: 'The model request could not reach a confirmed response.',
  timeout: 'The model request timed out before a complete response was received.',
  output_limit: 'The model response was incomplete because it reached its output token limit.',
  context_limit: 'The model response was incomplete because it reached its context limit.',
  content_filter: 'The model provider filtered the response before completion.',
  stream: 'The model response stream was incomplete.',
  parse: 'The model response could not be parsed into a valid result.',
  callback: 'Model usage accounting could not be confirmed; no further tools were executed.',
};
export const modelFailureMessage = (kind: ModelFailureKind): string => messages[kind];
export const isModelFailureKind = (value: unknown): value is ModelFailureKind =>
  typeof value === 'string' && Object.hasOwn(messages, value);
export const modelRequestId = (value: unknown): string | undefined =>
  typeof value === 'string' && /^(req_|req-)[a-zA-Z0-9_-]{1,120}$/.test(value) ? value : undefined;

/** Structural failure details only. Never keep provider messages, response bodies or causes. */
export class ModelRequestError extends Error {
  kind: ModelFailureKind;
  declare provider?: string;
  declare httpStatus?: number;
  declare requestId?: string;
  declare usage?: UsageReport;
  constructor(
    kind: ModelFailureKind,
    details: {
      provider?: string;
      httpStatus?: number;
      requestId?: string;
      usage?: UsageReport;
    } = {},
  ) {
    super(messages[kind]);
    this.name = 'ModelRequestError';
    this.kind = kind;
    if (isModelProvider(details.provider)) this.provider = details.provider;
    if (
      Number.isInteger(details.httpStatus) &&
      details.httpStatus! >= 100 &&
      details.httpStatus! <= 599
    )
      this.httpStatus = details.httpStatus;
    const requestId = modelRequestId(details.requestId);
    if (requestId) this.requestId = requestId;
    if (details.usage) this.usage = details.usage;
  }
}

/** Match only SDK structural codes and the exact Responses incomplete reason enum. */
export function streamFailureKind(value: unknown): ModelFailureKind {
  const chunk = record(value),
    code = chunk.code ?? record(chunk.error).code;
  if (modelQuotaExceeded(chunk) || modelQuotaExceeded(chunk.rawEvent)) return 'quota';
  if (
    code === 'max_tokens' ||
    code === 'max_output_tokens' ||
    (code === 'incomplete' && chunk.message === 'max_output_tokens')
  )
    return 'output_limit';
  if (code === 'content_filter' || (code === 'incomplete' && chunk.message === 'content_filter'))
    return 'content_filter';
  if (code === 'context_overflow' || code === 'context_length_exceeded') return 'context_limit';
  if (code === 'incomplete-tool-call' || code === 'invalid-tool-arguments') return 'parse';
  return 'stream';
}
