import type { StreamClient, ExecEvent } from './stream-client.ts';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { AGENT_RPC_MAX_BYTES, type AgentRpcFrame } from '../../shared/contracts/agent-rpc.ts';
import { AgentRpcPeer } from './peer.ts';

export type GuestTransportOptions = {
  sandboxes: StreamClient;
  sandboxId: string;
  bundle: string;
  createPeer: (send: (frame: AgentRpcFrame) => Promise<void>) => AgentRpcPeer;
  run: (peer: AgentRpcPeer) => Promise<unknown>;
  authorize: () => Promise<unknown>;
  onTiming?: (timing: GuestTiming) => void;
};
export type GuestTiming = {
  stage:
    | 'authorized'
    | 'prepared'
    | 'channel_ready'
    | 'dispatch_authorized'
    | 'initial_upload'
    | 'first_guest_request';
  elapsedMs: number;
};
type ExecStream = AsyncIterable<ExecEvent>;

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const transportFailure = () =>
  new Error('Sandbox agent transport ended without confirmation; work was not retried');

const preparations = new WeakMap<object, Map<string, Promise<string>>>();
const residentPaths = (bundle: string) => {
  const digest = createHash('sha256').update(bundle).digest('hex');
  const root = `/opt/render-bot-agent-resident-${digest}`;
  const bundlePath = `/opt/render-bot-agent-bundles/${digest}.mjs`;
  const verifyBundle = `test -f ${quote(bundlePath)} && test ! -L ${quote(bundlePath)} && test "$(sha256sum ${quote(bundlePath)} | cut -d ' ' -f 1)" = ${quote(digest)}`;
  const alive = `test -f ${quote(`${root}/ready`)} && pid=$(cat ${quote(`${root}/pid`)}) && case "$pid" in ''|*[!0-9]*) false;; *) kill -0 "$pid" 2>/dev/null && tr '\\0' '\\n' < "/proc/$pid/cmdline" | grep -Fx -- ${quote(root)} >/dev/null;; esac`;
  return { root, bundlePath, verifyBundle, alive };
};
async function checkedExec(
  sandboxes: GuestTransportOptions['sandboxes'],
  sandboxId: string,
  command: string,
  signal: AbortSignal,
): Promise<string> {
  try {
    const stream = await sandboxes.exec(sandboxId, command, undefined, signal);
    let exit: number | undefined;
    let output = '';
    for await (const event of stream) {
      if (event.type === 'exit') exit = event.exit_code;
      else if (event.stream === 'stdout') {
        output += event.data;
        if (output.length > 128) throw transportFailure();
      }
    }
    if (exit !== 0) throw transportFailure();
    return output;
  } catch {
    throw transportFailure();
  }
}

/** Preparing a process never dispatches a task. Uncertain starts are not retried. */
export async function prepareGuest({
  sandboxes,
  sandboxId,
  bundle,
}: Pick<GuestTransportOptions, 'sandboxes' | 'sandboxId' | 'bundle'>): Promise<string> {
  let prepared = preparations.get(sandboxes);
  if (!prepared) {
    prepared = new Map();
    preparations.set(sandboxes, prepared);
  }
  const paths = residentPaths(bundle);
  const key = `${sandboxId}:${paths.root}`;
  const existing = prepared.get(key);
  if (existing) return existing;
  if (prepared.size >= 256) prepared.delete(prepared.keys().next().value!);
  const promise = (async () => {
    const { root, bundlePath, verifyBundle, alive } = paths;
    const signal = AbortSignal.timeout(30_000);
    const status = await checkedExec(
      sandboxes,
      sandboxId,
      `test "$(id -u)" = 0 && test ! -L ${quote(root)} && install -d -m 700 ${quote(root)} ${quote(`${root}/runs`)} '/opt/render-bot-agent-bundles' && if [ -e ${quote(bundlePath)} ] || [ -L ${quote(bundlePath)} ]; then ${verifyBundle} && chmod 600 ${quote(bundlePath)} && printf 'AGENT_BUNDLE_CACHED\\n'; else printf 'AGENT_BUNDLE_MISSING\\n'; fi`,
      signal,
    );
    if (status === 'AGENT_BUNDLE_MISSING\n') {
      await sandboxes.upload(sandboxId, bundlePath, bundle, undefined, { signal }).catch(() => {
        throw transportFailure();
      });
    } else if (status !== 'AGENT_BUNDLE_CACHED\n') throw transportFailure();
    // Serialize readiness mutation separately from the daemon lifetime lock.
    // --close prevents the detached child inheriting the preparation lock.
    const launch = `${verifyBundle} && chmod 600 ${quote(bundlePath)} || exit 69; if ${alive}; then cat ${quote(`${root}/ready`)}; exit 0; fi; rm -f ${quote(`${root}/ready`)}; nohup flock -n ${quote(`${root}/lock`)} env -i HOME=/root PATH=/opt/bot-node/bin:/usr/bin:/bin /opt/bot-node/bin/node ${quote(bundlePath)} --resident ${quote(root)} </dev/null >/dev/null 2>&1 & for i in $(seq 1 100); do if ${alive}; then cat ${quote(`${root}/ready`)}; exit 0; fi; sleep 0.05; done; exit 70`;
    const boot = await checkedExec(
      sandboxes,
      sandboxId,
      `flock -w 10 --close ${quote(`${root}/prepare-lock`)} sh -c ${quote(launch)}`,
      signal,
    );
    if (!/^[a-f0-9-]{36}$/.test(boot)) throw transportFailure();
    return boot;
  })();
  prepared.set(key, promise);
  try {
    return await promise;
  } catch (error) {
    prepared.delete(key);
    throw error;
  }
}

/** No work is sent until this first, bounded control record is validated.
 * Only NOT_READY followed by a confirmed clean exit permits preparation. */
async function channelHandshake(stream: ExecStream): Promise<AsyncIterable<ExecEvent> | null> {
  const iterator = stream[Symbol.asyncIterator]();
  let buffer = '';
  let unavailable = false;
  let exit: number | undefined;
  let transferred = false;
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) {
        if (unavailable && exit === 0) return null;
        throw transportFailure();
      }
      const event = next.value;
      if (event.type === 'exit') {
        if (exit !== undefined || !unavailable) throw transportFailure();
        exit = event.exit_code;
        continue;
      }
      if (exit !== undefined) throw transportFailure();
      if (event.stream !== 'stdout') continue;
      if (unavailable) throw transportFailure();
      buffer += event.data;
      if (buffer.length > 128) throw transportFailure();
      const newline = buffer.indexOf('\n');
      if (newline < 0) continue;
      if (newline !== buffer.length - 1) throw transportFailure();
      if (buffer === 'AGENT_CHANNEL_NOT_READY\n') {
        unavailable = true;
        continue;
      }
      if (
        !/^AGENT_CHANNEL_READY [a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\n$/.test(
          buffer,
        )
      )
        throw transportFailure();
      transferred = true;
      return (async function* () {
        try {
          for (;;) {
            const event = await iterator.next();
            if (event.done) return;
            yield event.value;
          }
        } finally {
          await iterator.return?.(undefined);
        }
      })();
    }
  } finally {
    if (!transferred) void iterator.return?.(undefined).catch(() => {});
  }
}

/** One private invocation channel connects to a resident, sequential agent. */
export async function executeGuest({
  sandboxes,
  sandboxId,
  bundle,
  createPeer,
  run,
  authorize,
  onTiming,
}: GuestTransportOptions): Promise<unknown> {
  const { root, bundlePath, verifyBundle, alive } = residentPaths(bundle);
  let invocation = randomUUID();
  let directory = `${root}/runs/${invocation}`;
  const abort = new AbortController();
  const watcherAbort = new AbortController();
  const timeout = setTimeout(() => abort.abort(transportFailure()), 1_190_000);
  timeout.unref();
  let peer: AgentRpcPeer | undefined;
  let opened = false;
  const started = performance.now();
  const timing = (stage: GuestTiming['stage']) => {
    try {
      onTiming?.({ stage, elapsedMs: Math.round(performance.now() - started) });
    } catch {
      /* Timing cannot fail execution. */
    }
  };
  let done = false;
  let cancellation: unknown;
  let sequence = 0;
  const fail = (error: unknown) => {
    if (done) return;
    cancellation ??= error;
    peer?.fail(error);
    abort.abort();
  };
  const onAbort = () => peer?.fail(cancellation ?? transportFailure());
  abort.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await authorize();
    timing('authorized');
    const watch = async () => {
      let renewed = Date.now();
      while (!done) {
        await sleep(1000, undefined, { signal: watcherAbort.signal });
        if (done) return;
        await authorize();
        if (opened && Date.now() - renewed >= 5000) {
          await sandboxes
            .upload(sandboxId, `${root}/lease-${invocation}`, '1', undefined, {
              signal: abort.signal,
            })
            .catch(() => {
              throw transportFailure();
            });
          renewed = Date.now();
        }
      }
    };
    void watch().catch((error: unknown) => {
      if (!done && !watcherAbort.signal.aborted) fail(error);
    });
    let stream: AsyncIterable<ExecEvent> | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const command = `timeout -k 5 1180 sh -c ${quote(
        `if test ! -e ${quote(bundlePath)} || test ! -d ${quote(root)}; then printf 'AGENT_CHANNEL_NOT_READY\\n'; exit 0; fi; ${verifyBundle} && chmod 600 ${quote(bundlePath)} || exit 69; if ! (${alive}); then printf 'AGENT_CHANNEL_NOT_READY\\n'; exit 0; fi; boot=$(cat ${quote(`${root}/ready`)}); printf %s "$boot" | grep -Eq '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' || exit 69; install -d -m 700 ${quote(directory)} && printf %s "$boot" > ${quote(`${directory}/boot`)} && : > ${quote(`${directory}/output`)} && touch ${quote(`${root}/lease-${invocation}`)} && chmod 600 ${quote(`${directory}/output`)} ${quote(`${root}/lease-${invocation}`)} && touch ${quote(`${root}/ready-${invocation}`)} && printf 'AGENT_CHANNEL_READY %s\\n' "$boot" && exec env -i HOME=/root PATH=/opt/bot-node/bin:/usr/bin:/bin /opt/bot-node/bin/node ${quote(bundlePath)} --tail ${quote(directory)} "$(cat ${quote(`${root}/pid`)})"`,
      )}`;
      const raw = await sandboxes.exec(sandboxId, command, undefined, abort.signal).catch(() => {
        throw transportFailure();
      });
      stream = await channelHandshake(raw);
      if (stream) {
        opened = true;
        break;
      }
      if (attempt !== 0) throw transportFailure();
      preparations.get(sandboxes)?.delete(`${sandboxId}:${root}`);
      await prepareGuest({ sandboxes, sandboxId, bundle });
      timing('prepared');
      invocation = randomUUID();
      directory = `${root}/runs/${invocation}`;
    }
    if (!stream) throw transportFailure();
    timing('channel_ready');
    await authorize();
    timing('dispatch_authorized');
    peer = createPeer(async (frame) => {
      if (abort.signal.aborted) throw cancellation ?? transportFailure();
      const index = ++sequence;
      await sandboxes
        .upload(
          sandboxId,
          `${root}/in-${invocation}-${index}.json`,
          JSON.stringify(frame) + '\n',
          undefined,
          { signal: abort.signal },
        )
        .catch(() => {
          throw transportFailure();
        });
      if (index === 1) timing('initial_upload');
    });
    const activePeer = peer;
    const execution = Promise.resolve().then(() => run(activePeer));
    void execution.catch((error: unknown) => fail(error));
    let receivedFirst = false;
    const consume = async () => {
      let buffer = '';
      let exit: number | undefined;
      try {
        for await (const event of stream) {
          if (event.type === 'exit') {
            if (exit !== undefined) throw transportFailure();
            exit = event.exit_code;
            continue;
          }
          if (exit !== undefined) throw transportFailure();
          if (event.stream !== 'stdout') continue;
          buffer += event.data;
          let newline: number;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (!line || Buffer.byteLength(line) > AGENT_RPC_MAX_BYTES) throw transportFailure();
            const frame: unknown = JSON.parse(line);
            activePeer.accept(frame);
            if (
              !receivedFirst &&
              typeof frame === 'object' &&
              frame !== null &&
              'type' in frame &&
              frame.type === 'request'
            ) {
              receivedFirst = true;
              timing('first_guest_request');
            }
          }
          if (Buffer.byteLength(buffer) > AGENT_RPC_MAX_BYTES) throw transportFailure();
        }
        if (exit !== 0 || buffer.length) throw transportFailure();
        activePeer.fail(new Error('Sandbox agent exited before replying'));
      } catch {
        const error = cancellation ?? transportFailure();
        fail(error);
        throw error;
      }
    };
    const [result] = await Promise.all([execution, consume()]);
    return result;
  } catch (error) {
    preparations.get(sandboxes)?.delete(`${sandboxId}:${root}`);
    fail(error);
    throw cancellation ?? transportFailure();
  } finally {
    done = true;
    watcherAbort.abort();
    clearTimeout(timeout);
    abort.signal.removeEventListener('abort', onAbort);
    peer?.fail();
    abort.abort();
    if (opened) {
      // Cancel only this invocation. Its immutable claim prevents replay; an
      // uncertain cancellation is left for the daemon's execution deadline.
      if (cancellation)
        await sandboxes
          .upload(sandboxId, `${root}/cancel-${invocation}`, '1', undefined, {
            signal: AbortSignal.timeout(10_000),
          })
          .catch(() => {});
      // Keep claimed/done as tombstones, remove transcript files only after done.
      await checkedExec(
        sandboxes,
        sandboxId,
        `if test -f ${quote(`${directory}/done`)}; then rm -f -- ${quote(`${directory}/output`)} ${quote(root)}/in-${invocation}-*.json; fi`,
        AbortSignal.timeout(10_000),
      ).catch(() => {});
    }
  }
}
