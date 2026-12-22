import { fileURLToPath } from 'node:url';
import { isRecord } from '../../shared/contracts/validation.ts';

/** Worker callbacks answer every thrown error with a generic 400, so the server
 * must keep enough evidence to say which check rejected a callback.
 * Never log request bodies, headers other than Render's request ID, or database
 * error messages and details, which can carry stored values. */
type FailureInput = {
  path: string;
  error: unknown;
  httpStatus: number;
  workspaceId?: string;
  renderRequestId?: string | string[];
};
type FailureDetails = Record<string, string | number>;

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const TASK_ROUTE = new RegExp(`^/internal/tasks/(${UUID})/([a-z0-9-]{1,40})$`);
const SESSION_ROUTE = new RegExp(`^/(internal|bridge)/(${UUID})(?:/([a-z0-9-]{1,40}))?$`);

function route(path: string): FailureDetails | undefined {
  const task = TASK_ROUTE.exec(path);
  if (task) return { taskId: task[1], operation: task[2] };
  const session = SESSION_ROUTE.exec(path);
  if (session)
    return {
      sessionId: session[2],
      operation: `${session[1]}${session[3] ? `:${session[3]}` : ''}`,
    };
  if (path.startsWith('/internal/') || path.startsWith('/bridge/')) return { operation: 'other' };
  return undefined;
}

/** Application frames name the check that threw; several are kept because
 * wrappers (such as tenant database errors) rethrow from a shared helper. */
function origin(error: Error): string | undefined {
  const frames: string[] = [];
  for (const line of (error.stack ?? '').split('\n').slice(1)) {
    if (frames.length === 5) break;
    const frame =
      /\((?:file:\/\/)?(\/[^():]+):(\d+):\d+\)$|at (?:file:\/\/)?(\/[^():]+):(\d+):\d+$/.exec(
        line.trim(),
      );
    const file = frame?.[1] ?? frame?.[3];
    const lineNumber = frame?.[2] ?? frame?.[4];
    if (!file || !lineNumber || !file.startsWith(ROOT) || file.includes('/node_modules/')) continue;
    const relative = file.slice(ROOT.length);
    if (/^(src|shared)\/[A-Za-z0-9_./-]{1,200}\.ts$/.test(relative))
      frames.push(`${relative}:${lineNumber}`);
  }
  return frames.length ? frames.join(' < ') : undefined;
}

function message(text: string): string {
  const printable = Array.from(text, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f ? ' ' : char;
  }).join('');
  return printable
    .replace(/\bhttps?:\/\/\S+/gi, '<url>')
    .replace(/\bBearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/[A-Za-z0-9+/_=]{24,}/g, '<redacted>')
    .slice(0, 300);
}

export function workerRouteFailure(input: FailureInput): FailureDetails | undefined {
  const where = route(input.path);
  if (!where) return undefined;
  const { error } = input;
  const details: FailureDetails = { ...where, httpStatus: input.httpStatus };
  if (input.workspaceId && /^ws_[a-f0-9-]{36}$/.test(input.workspaceId))
    details.workspaceId = input.workspaceId;
  const requestId = input.renderRequestId;
  if (
    typeof requestId === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}(?:-[a-f0-9]{4}){0,3}(?:-[a-f0-9]{12})?$/i.test(requestId)
  )
    details.renderRequestId = requestId;
  if (!isRecord(error)) {
    details.errorType = typeof error;
    return details;
  }
  if (typeof error.code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(error.code))
    details.code = error.code;
  // Database errors (pg sets severity) can echo stored values in their message and detail.
  const database = typeof error.severity === 'string';
  if (database) {
    if (typeof error.routine === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(error.routine))
      details.routine = error.routine;
  }
  if (error instanceof Error) {
    if (error.name !== 'Error' && /^[A-Za-z]{1,40}$/.test(error.name)) details.name = error.name;
    if (!database) details.message = message(error.message);
    const site = origin(error);
    if (site) details.origin = site;
  }
  return details;
}

export function logWorkerRouteFailure(input: FailureInput): void {
  // Diagnostics must never change the response or replace the original failure.
  try {
    const details = workerRouteFailure(input);
    if (details) console.warn('[worker-route-failure]', JSON.stringify(details));
  } catch {
    // Logging failure is not a request failure.
  }
}
