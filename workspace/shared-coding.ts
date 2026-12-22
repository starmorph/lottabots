// Standalone sandbox runner. Model credentials and provider adapters remain on the host.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  runCapturedProcess,
  combineCapturedResults,
  OUTPUT_CAPTURE_LIMIT,
  type CapturedExit,
} from './output-capture.ts';
const empty = (): CapturedExit => ({
  status: 0,
  stdout: '',
  stderr: '',
  outputCapture: {
    complete: true,
    stdoutBytes: 0,
    stderrBytes: 0,
    capturedStdoutBytes: 0,
    capturedStderrBytes: 0,
    limitBytes: OUTPUT_CAPTURE_LIMIT,
  },
});
export async function runSharedCoding({
  cwd,
  exchangeDirectory,
  env,
  exchange,
}: {
  cwd: string;
  exchangeDirectory: string;
  env: Record<string, string>;
  exchange?: (id: number, body: string) => Promise<unknown>;
}): Promise<CapturedExit> {
  const deadline = Date.now() + 600000;
  const transfer =
    exchange ??
    (async (id: number, body: string) => {
      process.stdout.write(JSON.stringify({ id, path: '/render/coding/turn', body }) + '\n');
      const expires = Math.min(deadline, Date.now() + 190000);
      while (Date.now() < expires) {
        let raw: string;
        try {
          raw = await readFile(join(exchangeDirectory, `${id}.json`), 'utf8');
        } catch {
          await delay(50);
          continue;
        }
        const value: unknown = JSON.parse(raw);
        if (
          !value ||
          typeof value !== 'object' ||
          !('status' in value) ||
          value.status !== 200 ||
          !('body' in value) ||
          typeof value.body !== 'string'
        )
          throw new Error('Coding reply unavailable');
        return JSON.parse(value.body) as unknown;
      }
      throw new Error('Coding reply timed out');
    });
  let captured = empty(),
    last: CapturedExit | undefined;
  for (let turn = 0; turn < 30; turn++) {
    let reply: unknown;
    try {
      reply = await transfer(turn + 1, JSON.stringify(last ? { result: last } : {}));
    } catch {
      return {
        ...captured,
        status: 1,
        error: 'Coding model response was not confirmed; no command was retried.',
      };
    }
    if (!reply || typeof reply !== 'object')
      return { ...captured, status: 1, error: 'Invalid coding response' };
    if (
      'done' in reply &&
      reply.done === true &&
      'text' in reply &&
      typeof reply.text === 'string'
    ) {
      const summary = reply.text + '\n',
        remaining =
          OUTPUT_CAPTURE_LIMIT -
          captured.outputCapture.capturedStdoutBytes -
          captured.outputCapture.capturedStderrBytes;
      if (Buffer.byteLength(summary) > remaining)
        return { ...captured, status: 1, error: 'Coding summary exceeds retained output budget' };
      const final = empty();
      final.stdout = summary;
      final.outputCapture.stdoutBytes = final.outputCapture.capturedStdoutBytes =
        Buffer.byteLength(summary);
      return combineCapturedResults(captured, final);
    }
    if (
      !('command' in reply) ||
      typeof reply.command !== 'string' ||
      !reply.command.trim() ||
      reply.command.length > 8000
    )
      return { ...captured, status: 1, error: 'Invalid coding command' };
    const remaining =
      OUTPUT_CAPTURE_LIMIT -
      captured.outputCapture.capturedStdoutBytes -
      captured.outputCapture.capturedStderrBytes;
    if (remaining <= 0 || Date.now() >= deadline)
      return {
        ...captured,
        status: 1,
        error: 'Coding budget reached; no further command executed',
      };
    last = await runCapturedProcess('/bin/bash', ['-lc', reply.command], {
      cwd,
      env,
      milliseconds: Math.min(120000, deadline - Date.now()),
      limitBytes: remaining,
    });
    captured = combineCapturedResults(captured, last);
    if (!last.outputCapture.complete)
      return {
        ...captured,
        error: 'Coding command stopped with incomplete output; execution was not retried',
      };
  }
  return { ...captured, status: 1, error: 'Coding reached its 30-turn limit' };
}
