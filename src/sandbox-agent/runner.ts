import type { StreamClient } from './stream-client.ts';
import type { AgentOptions, AgentState, Checkpoint } from '../../shared/contracts/model.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import { agentBundle } from './bundle.ts';
import { AgentRpcPeer } from './peer.ts';
import { agentServices } from './services.ts';
import { executeGuest, prepareGuest } from './transport.ts';

export async function prepareSandboxAgent({
  sandboxes,
  sandboxId,
}: {
  sandboxes: StreamClient;
  sandboxId: string;
}): Promise<void> {
  await prepareGuest({ sandboxes, sandboxId, bundle: await agentBundle() });
}

export async function executeSandboxAgent({
  sandboxes,
  sandboxId,
  options,
  replayKey,
}: {
  sandboxes: StreamClient;
  sandboxId: string;
  options: AgentOptions;
  replayKey?: string;
}) {
  const services = agentServices(options, replayKey);
  const started = performance.now();
  const timings: Array<{ stage: string; elapsedMs: number }> = [];
  let bootstrapState: AgentState | undefined;
  let bootstrapRecovery:
    | Promise<
        | { ok: true; value: { checkpoint: Checkpoint | null; deliveryVersion: number | null } }
        | { ok: false; error: unknown }
      >
    | undefined;
  try {
    const bundle = await agentBundle();
    const bridgeOffset = performance.now() - started;
    timings.push({ stage: 'bundle_ready', elapsedMs: Math.round(bridgeOffset) });
    const result = await executeGuest({
      sandboxes,
      sandboxId,
      bundle,
      onTiming: (timing) => {
        if (timings.length < 12)
          timings.push({ ...timing, elapsedMs: Math.round(bridgeOffset + timing.elapsedMs) });
      },
      authorize: async () => {
        const state = await options.getState();
        if (
          state.stopped ||
          state.mode !== 'agent' ||
          !state.workspace?.ready ||
          state.workspace.stopped ||
          state.workspace.sandboxId !== sandboxId
        )
          throw new Error('Agent sandbox authorization changed');
        bootstrapState = state;
        // Read-only recovery load overlaps private bundle/setup I/O. Keep its
        // rejection handled until run so cancellation cannot leak a promise.
        if (options.recovery && !bootstrapRecovery) {
          const recovery = options.recovery;
          bootstrapRecovery = recovery.load().then(
            (checkpoint) => ({
              ok: true as const,
              value: { checkpoint, deliveryVersion: recovery.deliveryVersion ?? null },
            }),
            (error: unknown) => ({ ok: false as const, error }),
          );
        }
      },
      createPeer: (send) => {
        const peer = new AgentRpcPeer({
          timeoutMs: 1_200_000,
          send,
          handle: (method, params) => services.handle(peer, method, params),
          encodeError: services.encodeError,
        });
        return peer;
      },
      run: async (peer) => {
        const saved = await bootstrapRecovery;
        if (saved && !saved.ok) throw saved.error;
        if (!bootstrapState) throw new Error('Agent bootstrap authorization missing');
        return peer.request('run', {
          durable: !!options.recovery,
          bootstrap: { state: bootstrapState, recovery: saved?.value ?? null },
          ...(options.stepTurn === undefined ? {} : { stepTurn: options.stepTurn }),
        });
      },
    });
    if (typeof result === 'string') return result;
    if (isRecord(result) && result.done === false && Object.keys(result).length === 1)
      return { done: false };
    throw new Error('Invalid sandbox agent completion');
  } catch (error) {
    throw services.unwrap(error);
  } finally {
    console.info(JSON.stringify({ event: 'sandbox_agent_timing', stages: timings }));
  }
}

export function sandboxAgentEnabled(env = process.env): boolean {
  const placement = env.AGENT_RUNTIME ?? 'sandbox';
  if (placement !== 'sandbox' && placement !== 'workflow')
    throw new Error('AGENT_RUNTIME must be sandbox or workflow');
  return placement === 'sandbox';
}
