import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { AGENT_RPC_MAX_BYTES, parseAgentRpcFrame } from '../shared/contracts/agent-rpc.ts';
import { guestAgent } from '../src/sandbox-agent/guest.ts';

const MAX_CHANNEL_BYTES = 256 * 1024 * 1024;
const missing = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

async function publishMarker(path: string, contents: string): Promise<void> {
  const pending = `${path}.pending`;
  await writeFile(pending, contents, { mode: 0o600 });
  await rename(pending, path);
}

/** One process owns admission; every invocation gets a separate peer and state. */
export async function residentAgent(root: string): Promise<void> {
  const boot = randomUUID();
  await mkdir(`${root}/runs`, { recursive: true, mode: 0o700 });
  await writeFile(`${root}/pid`, String(process.pid), { mode: 0o600 });
  await publishMarker(`${root}/ready`, boot);
  let lastSweep = 0;
  for (;;) {
    let entries = await readdir(root);
    if (Date.now() - lastSweep > 60_000) {
      lastSweep = Date.now();
      await sweep(root, entries);
      entries = await readdir(root);
    }
    const ready = entries.filter((name) => /^ready-[a-f0-9-]{36}$/.test(name)).sort();
    for (const entry of ready) {
      const id = entry.slice(6);
      await unlink(`${root}/${entry}`);
      const directory = `${root}/runs/${id}`;
      // Claim outlives the bridge's maximum lifetime: duplicate markers cannot
      // replay an invocation while its transport can still exist.
      try {
        await writeFile(`${directory}/claimed`, '1', { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EEXIST') continue;
        throw error;
      }
      if ((await readFile(`${directory}/boot`, 'utf8')) !== boot) {
        await publishMarker(`${directory}/done`, '1');
        await clearPayloads(root, directory, id);
        continue;
      }
      await invocation(root, directory, id);
    }
    await sleep(20);
  }
}

async function invocation(root: string, directory: string, id: string): Promise<void> {
  let completed = false;
  let closed = false;
  let runId: number | undefined;
  let bytes = 0;
  const peer = guestAgent(async (frame) => {
    if (closed) throw new Error('Agent invocation closed');
    const line = JSON.stringify(frame) + '\n';
    bytes += Buffer.byteLength(line);
    if (bytes > MAX_CHANNEL_BYTES) throw new Error('Agent channel exceeds limit');
    await appendFile(`${directory}/output`, line, { mode: 0o600 });
    if (frame.type === 'reply' && frame.id === runId) completed = true;
  });
  const deadline = Date.now() + 1_180_000;
  let succeeded = false;
  try {
    for (let sequence = 1; !completed;) {
      if (peer.closed) throw new Error('Agent peer closed');
      if (Date.now() >= deadline) throw new Error('Agent invocation expired');
      // A bridge can outlive a disconnected SDK consumer. Only the authorized
      // host renews this lease; local bridge activity does not count as liveness.
      if (Date.now() - (await stat(`${root}/lease-${id}`)).mtimeMs > 15_000)
        throw new Error('Agent host lease expired');
      try {
        await readFile(`${root}/cancel-${id}`);
        throw new Error('Agent invocation cancelled');
      } catch (error) {
        if (!missing(error)) throw error;
      }
      const path = `${root}/in-${id}-${sequence}.json`;
      let contents: string;
      try {
        contents = await readFile(path, 'utf8');
      } catch (error) {
        if (!missing(error)) throw error;
        await sleep(20);
        continue;
      }
      if (Buffer.byteLength(contents) > AGENT_RPC_MAX_BYTES + 1)
        throw new Error('Agent mailbox exceeds limit');
      if (!contents.endsWith('\n')) {
        await sleep(20);
        continue;
      }
      const frame = parseAgentRpcFrame(JSON.parse(contents) as unknown);
      if (sequence === 1 && (frame.type !== 'request' || frame.method !== 'run'))
        throw new Error('Agent run required');
      await unlink(path);
      sequence++;
      if (frame.type === 'request' && frame.method === 'run') {
        if (runId !== undefined) throw new Error('Agent run already started');
        runId = frame.id;
      }
      peer.accept(frame);
    }
    succeeded = true;
  } catch {
    // Only the trusted host decides whether a failed operation can be resumed.
  } finally {
    closed = true;
    peer.fail(new Error('Agent invocation closed; execution was not retried'));
    await publishMarker(`${directory}/done`, succeeded ? '0' : '1');
    if (!succeeded) await clearPayloads(root, directory, id);
  }
}

async function clearPayloads(root: string, directory: string, id: string): Promise<void> {
  await rm(`${directory}/output`, { force: true });
  for (const entry of await readdir(root)) {
    if (entry.startsWith(`in-${id}-`) && entry.endsWith('.json'))
      await rm(`${root}/${entry}`, { force: true });
  }
}

/** A lost host cannot leave transcripts forever. One hour exceeds the entire
 * bridge lifetime, so expired channels can no longer have a valid reader. */
async function sweep(root: string, entries: string[]): Promise<void> {
  const cutoff = Date.now() - 3_600_000;
  for (const entry of entries) {
    if (!/^(?:in-|cancel-|ready-|lease-)[a-f0-9-]{36}(?:-\d+\.json)?$/.test(entry)) continue;
    try {
      if ((await stat(`${root}/${entry}`)).mtimeMs < cutoff)
        await rm(`${root}/${entry}`, { force: true });
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  for (const id of await readdir(`${root}/runs`)) {
    if (!/^[a-f0-9-]{36}$/.test(id)) continue;
    const directory = `${root}/runs/${id}`;
    if ((await stat(directory)).mtimeMs < cutoff) await rm(directory, { recursive: true });
  }
}
