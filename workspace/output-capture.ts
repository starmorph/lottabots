// Standalone Node 24 guest module. Uploaded beside the workspace adapter; no host imports.
import { spawn } from 'node:child_process';

export const OUTPUT_CAPTURE_LIMIT = 1_000_000;
export type OutputCapture = {
  complete: boolean;
  reason?: 'output_limit' | 'timeout' | 'spawn_error';
  stdoutBytes: number;
  stderrBytes: number;
  capturedStdoutBytes: number;
  capturedStderrBytes: number;
  limitBytes: number;
};
export type CapturedExit = {
  status: number | null;
  stdout: string;
  stderr: string;
  outputCapture: OutputCapture;
  error?: string;
};

// Keep only complete UTF-8 characters if capture stops inside a multibyte sequence.
function retainedPrefix(bytes: Buffer, interrupted: boolean): Buffer {
  if (!interrupted || bytes.length === 0) return bytes;
  let start = bytes.length - 1;
  while (start > 0 && (bytes[start] & 0xc0) === 0x80) start--;
  const first = bytes[start];
  const width =
    first >= 0xf0 && first <= 0xf4
      ? 4
      : first >= 0xe0 && first <= 0xef
        ? 3
        : first >= 0xc2 && first <= 0xdf
          ? 2
          : 1;
  return bytes.length - start < width ? bytes.subarray(0, start) : bytes;
}

/** Capture a bounded prefix while draining both pipes. Never retry the process. */
export function runCapturedProcess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    milliseconds: number;
    input?: string;
    limitBytes?: number;
  },
): Promise<CapturedExit> {
  const limitBytes = options.limitBytes ?? OUTPUT_CAPTURE_LIMIT;
  if (
    !Number.isSafeInteger(limitBytes) ||
    limitBytes < 0 ||
    limitBytes > OUTPUT_CAPTURE_LIMIT ||
    !Number.isFinite(options.milliseconds) ||
    options.milliseconds <= 0
  )
    throw new Error('Invalid process capture bounds');
  return new Promise((resolveRun) => {
    const stdout: Buffer[] = [],
      stderr: Buffer[] = [];
    let stdoutBytes = 0,
      stderrBytes = 0,
      retained = 0;
    let reason: OutputCapture['reason'];
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    const kill = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* Group already exited. */
        }
      }
    };
    const stop = (failure: NonNullable<OutputCapture['reason']>) => {
      reason ??= failure;
      kill();
    };
    const timer = setTimeout(() => stop('timeout'), options.milliseconds);
    const capture = (stream: 'stdout' | 'stderr', bytes: Buffer) => {
      if (stream === 'stdout') stdoutBytes += bytes.length;
      else stderrBytes += bytes.length;
      // Already interrupted: drain but never add bytes after the captured prefix.
      if (reason) return;
      const length = Math.min(bytes.length, limitBytes - retained);
      if (length > 0) {
        (stream === 'stdout' ? stdout : stderr).push(Buffer.from(bytes.subarray(0, length)));
        retained += length;
      }
      if (length < bytes.length) stop('output_limit');
    };
    child.stdout.on('data', (bytes: Buffer) => capture('stdout', bytes));
    child.stderr.on('data', (bytes: Buffer) => capture('stderr', bytes));
    child.on('error', () => stop('spawn_error'));
    child.on('close', (status) => {
      clearTimeout(timer);
      kill();
      const out = retainedPrefix(Buffer.concat(stdout), reason !== undefined);
      const err = retainedPrefix(Buffer.concat(stderr), reason !== undefined);
      resolveRun({
        status,
        stdout: out.toString('utf8'),
        stderr: err.toString('utf8'),
        outputCapture: {
          complete: reason === undefined,
          ...(reason ? { reason } : {}),
          stdoutBytes,
          stderrBytes,
          capturedStdoutBytes: out.length,
          capturedStderrBytes: err.length,
          limitBytes,
        },
      });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
}

/** Coding installation and execution share one output budget and retain both transcripts. */
export function combineCapturedResults(first: CapturedExit, second: CapturedExit): CapturedExit {
  const a = first.outputCapture,
    b = second.outputCapture;
  return {
    ...second,
    stdout: first.stdout + second.stdout,
    stderr: first.stderr + second.stderr,
    outputCapture: {
      complete: a.complete && b.complete,
      ...(a.reason || b.reason ? { reason: a.reason ?? b.reason } : {}),
      stdoutBytes: a.stdoutBytes + b.stdoutBytes,
      stderrBytes: a.stderrBytes + b.stderrBytes,
      capturedStdoutBytes: a.capturedStdoutBytes + b.capturedStdoutBytes,
      capturedStderrBytes: a.capturedStderrBytes + b.capturedStderrBytes,
      limitBytes: OUTPUT_CAPTURE_LIMIT,
    },
  };
}
