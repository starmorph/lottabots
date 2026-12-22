import { open, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

/** Stateless SDK stdout bridge; the agent runs in its separate resident PID. */
export async function tailAgent(directory: string, pid: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Agent PID required');
  const file = await open(`${directory}/output`, 'r');
  let offset = 0;
  try {
    for (;;) {
      const info = await file.stat();
      if (info.size > 256 * 1024 * 1024) throw new Error('Agent output exceeds limit');
      if (info.size > offset) {
        const buffer = Buffer.alloc(Math.min(65536, info.size - offset));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
        if (!bytesRead) throw new Error('Agent output ended unexpectedly');
        offset += bytesRead;
        await new Promise<void>((resolve, reject) => {
          process.stdout.write(buffer.subarray(0, bytesRead), (error) =>
            error ? reject(error) : resolve(),
          );
        });
        continue;
      }
      let done: string | undefined;
      try {
        done = await readFile(`${directory}/done`, 'utf8');
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
      }
      // An older writer may expose an empty file before committing its status.
      // Absence and an empty marker both mean completion is not confirmed yet.
      if (done !== undefined && done !== '') {
        if ((await file.stat()).size > offset) continue;
        process.exitCode = done === '0' ? 0 : 1;
        return;
      }
      process.kill(pid, 0);
      await sleep(20);
    }
  } finally {
    await file.close();
  }
}
