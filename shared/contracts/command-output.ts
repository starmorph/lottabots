import { isRecord } from './validation.ts';

/** Byte counts describe raw pipe bytes; decoded UTF-8 text can contain replacement characters. */
export type OutputCapture = {
  complete: boolean;
  reason?: 'output_limit' | 'timeout' | 'spawn_error';
  stdoutBytes: number;
  stderrBytes: number;
  capturedStdoutBytes: number;
  capturedStderrBytes: number;
  limitBytes: number;
};
export const COMMAND_OUTPUT_PAGE_MAX = 12_000;
export const COMMAND_OUTPUT_PREVIEW_CHARS = 2_000;
export type CommandOutputRequest = {
  taskId: string;
  resultId: string;
  stream: 'stdout' | 'stderr';
  offset: number;
  limit: number;
};
export type CommandOutputReference = { taskId: string; resultId: string; digest: string };
export type CommandOutputPage = {
  stream: 'stdout' | 'stderr';
  text: string;
  offset: number;
  offsetUnit: 'unicode_code_points';
  nextOffset: number | null;
  /** Number of captured code points; this does not claim uncaptured output is available. */
  totalChars: number;
  /** null means the legacy result did not report capture completeness. */
  captureComplete: boolean | null;
  outputCapture?: OutputCapture;
};
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export function parseOutputCapture(value: unknown): OutputCapture {
  if (
    !isRecord(value) ||
    typeof value.complete !== 'boolean' ||
    !count(value.stdoutBytes) ||
    !count(value.stderrBytes) ||
    !count(value.capturedStdoutBytes) ||
    !count(value.capturedStderrBytes) ||
    !count(value.limitBytes) ||
    value.limitBytes < 1
  )
    throw new Error('Invalid command output capture metadata');
  const reason = value.reason;
  if (
    reason !== undefined &&
    reason !== 'output_limit' &&
    reason !== 'timeout' &&
    reason !== 'spawn_error'
  )
    throw new Error('Invalid command output capture reason');
  if (
    value.capturedStdoutBytes > value.stdoutBytes ||
    value.capturedStderrBytes > value.stderrBytes ||
    value.capturedStdoutBytes > value.limitBytes - value.capturedStderrBytes ||
    (value.complete &&
      (reason !== undefined ||
        value.capturedStdoutBytes !== value.stdoutBytes ||
        value.capturedStderrBytes !== value.stderrBytes)) ||
    (!value.complete && reason === undefined)
  )
    throw new Error('Inconsistent command output capture metadata');
  return {
    complete: value.complete,
    ...(reason ? { reason } : {}),
    stdoutBytes: value.stdoutBytes,
    stderrBytes: value.stderrBytes,
    capturedStdoutBytes: value.capturedStdoutBytes,
    capturedStderrBytes: value.capturedStderrBytes,
    limitBytes: value.limitBytes,
  };
}
function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    value.trim() === value &&
    !value.includes('\0')
  );
}
function pageRange(offset: unknown, limit: unknown): { offset: number; limit: number } {
  if (!count(offset) || !count(limit) || limit < 1 || limit > COMMAND_OUTPUT_PAGE_MAX)
    throw new Error('Invalid command output page range');
  return { offset, limit };
}
export function parseCommandOutputRequest(value: unknown): CommandOutputRequest {
  if (
    !isRecord(value) ||
    !identifier(value.taskId) ||
    !identifier(value.resultId) ||
    (value.stream !== 'stdout' && value.stream !== 'stderr')
  )
    throw new Error('Invalid command output read request');
  return {
    taskId: value.taskId,
    resultId: value.resultId,
    stream: value.stream,
    ...pageRange(
      value.offset === undefined ? 0 : value.offset,
      value.limit === undefined ? COMMAND_OUTPUT_PAGE_MAX : value.limit,
    ),
  };
}
/** Offsets and limits count Unicode code points, not bytes or UTF-16 code units.
 * Iteration preserves surrogate pairs and bounds temporary storage to one page. */
export function commandOutputPage(
  text: string,
  request: Pick<CommandOutputRequest, 'stream' | 'offset' | 'limit'>,
  capture?: OutputCapture,
): CommandOutputPage {
  const { offset, limit } = pageRange(request.offset, request.limit);
  if (request.stream !== 'stdout' && request.stream !== 'stderr')
    throw new Error('Invalid command output stream');
  const characters: string[] = [];
  let totalChars = 0;
  for (const character of text) {
    if (totalChars >= offset && characters.length < limit) characters.push(character);
    totalChars++;
  }
  if (offset > totalChars) throw new Error('Command output offset exceeds captured length');
  const outputCapture = capture === undefined ? undefined : parseOutputCapture(capture);
  const end = offset + characters.length;
  return {
    stream: request.stream,
    text: characters.join(''),
    offset,
    offsetUnit: 'unicode_code_points',
    nextOffset: end < totalChars ? end : null,
    totalChars,
    captureComplete: outputCapture?.complete ?? null,
    ...(outputCapture ? { outputCapture } : {}),
  };
}
export type CommandResultPreview = {
  stdout: string;
  stderr: string;
  error?: string;
  exitCode?: number;
  outputReference: CommandOutputReference;
  stdoutChars: number;
  stderrChars: number;
  stdoutPreviewTruncated: boolean;
  stderrPreviewTruncated: boolean;
  captureComplete: boolean | null;
  outputCapture?: OutputCapture;
};
/** Model preview only. Full captured strings remain in the immutable durable result. */
export function commandResultPreview(
  result: {
    stdout?: string;
    stderr?: string;
    error?: string;
    exitCode?: number;
    outputCapture?: OutputCapture;
  },
  reference: CommandOutputReference,
  maxChars = COMMAND_OUTPUT_PREVIEW_CHARS,
): CommandResultPreview {
  if (
    !identifier(reference.taskId) ||
    !identifier(reference.resultId) ||
    !/^[a-f0-9]{64}$/.test(reference.digest)
  )
    throw new Error('Invalid command output reference');
  const stdout = commandOutputPage(
    result.stdout ?? '',
    { stream: 'stdout', offset: 0, limit: maxChars },
    result.outputCapture,
  );
  const stderr = commandOutputPage(
    result.stderr ?? '',
    { stream: 'stderr', offset: 0, limit: maxChars },
    result.outputCapture,
  );
  return {
    stdout: stdout.text,
    stderr: stderr.text,
    ...(result.error === undefined ? {} : { error: result.error }),
    ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    outputReference: { ...reference },
    stdoutChars: stdout.totalChars,
    stderrChars: stderr.totalChars,
    stdoutPreviewTruncated: stdout.nextOffset !== null,
    stderrPreviewTruncated: stderr.nextOffset !== null,
    captureComplete: stdout.captureComplete,
    ...(stdout.outputCapture ? { outputCapture: stdout.outputCapture } : {}),
  };
}
