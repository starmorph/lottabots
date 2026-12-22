import { readFile, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolve } from 'node:path';
import { AGENT_RPC_MAX_BYTES, parseAgentRpcFrame } from '../shared/contracts/agent-rpc.ts';
import { guestAgent } from '../src/sandbox-agent/guest.ts';
import { residentAgent } from './agent-resident.ts';
import { tailAgent } from './agent-tail.ts';

const resident = process.argv[2] === '--resident';
const tail = process.argv[2] === '--tail';
const directory = process.argv[resident || tail ? 3 : 2];
if (!directory || resolve(directory) !== directory) throw new Error('Agent mailbox required');
if (resident) {
  await residentAgent(directory);
  process.exit(0);
}
if (tail) {
  try {
    await tailAgent(directory, Number(process.argv[4]));
  } catch {
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}
await writeFile(`${directory}/pid`, String(process.pid), { mode: 0o600 });
let completed = false;
let runId: number | undefined;
const peer = guestAgent(async (frame) => {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(JSON.stringify(frame) + '\n', (error) =>
      error ? reject(error) : resolve(),
    );
  });
  if (frame.type === 'reply' && frame.id === runId) completed = true;
});
const deadline = Date.now() + 1_180_000;
try {
  for (let sequence = 1; !completed;) {
    if (Date.now() >= deadline) throw new Error('Agent lifetime ended');
    const path = `${directory}/in-${sequence}.json`;
    let contents: string;
    try {
      contents = await readFile(path, 'utf8');
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
      await sleep(20);
      continue;
    }
    if (Buffer.byteLength(contents) > AGENT_RPC_MAX_BYTES + 1)
      throw new Error('Agent mailbox exceeds limit');
    // SDK uploads are visible while being written. The terminator commits one full frame.
    if (!contents.endsWith('\n')) {
      await sleep(20);
      continue;
    }
    const decoded: unknown = JSON.parse(contents);
    const frame = parseAgentRpcFrame(decoded);
    await unlink(path);
    sequence++;
    if (frame.type === 'request' && frame.method === 'run') runId = frame.id;
    peer.accept(frame);
  }
} catch {
  peer.fail(new Error('Sandbox agent channel ended; execution was not retried'));
  process.stderr.write('Sandbox agent channel ended without completion.\n');
  process.exitCode = 1;
}
