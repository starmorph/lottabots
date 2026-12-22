import { randomUUID } from 'node:crypto';
import type { AgentOptions, Recovery } from '../../shared/contracts/model.ts';
import {
  parseAgentRpcFault,
  type AgentRpcFrame,
  type AgentRpcFault,
} from '../../shared/contracts/agent-rpc.ts';
import {
  agentState,
  actionResult,
  toolResult,
  modelResult,
  checkpoint,
} from '../../shared/contracts/agent-values.ts';
import { isInteger, record } from '../../shared/contracts/validation.ts';
import { AgentStop } from '../../shared/contracts/agent-stop.ts';
import { runAgentLoop } from '../agent/loop.ts';
import { isModelFailureKind, ModelRequestError } from '../providers/model-failure.ts';
import { AgentRpcPeer, RpcRemoteError } from './peer.ts';

class RemoteModelFailure extends ModelRequestError {
  readonly fault: AgentRpcFault;
  constructor(fault: AgentRpcFault) {
    if (!isModelFailureKind(fault.kind)) throw new Error('Invalid remote model failure');
    super(fault.kind, { httpStatus: fault.httpStatus });
    this.fault = fault;
  }
}

/** The error class narrows an unexpected guest failure without forwarding its
 * message, which may contain task content. */
function errorClass(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  return /^[A-Za-z]{1,40}$/.test(name) ? name : 'Error';
}

/** No HTTP client, provider configuration, credentials or persistence capabilities. */
export function guestAgent(send: (frame: AgentRpcFrame) => Promise<void>) {
  const operations = new Map<string, (model: unknown) => Promise<unknown>>();
  let started = false;
  const peer = new AgentRpcPeer({
    timeoutMs: 1_200_000,
    send,
    encodeError: (error) =>
      error instanceof RemoteModelFailure || error instanceof RpcRemoteError
        ? error.fault
        : error instanceof AgentStop
          ? { message: error.message.slice(0, 2000) }
          : { message: `Sandbox agent execution failed (${errorClass(error)}).` },
    handle: async (method, value) => {
      const input = record(value);
      if (method === 'operation') {
        if (typeof input.id !== 'string') throw new Error('Invalid operation callback');
        const operation = operations.get(input.id);
        if (!operation) throw new Error('Unknown operation callback');
        // An operation is callable once, even when its completion is lost.
        operations.delete(input.id);
        return operation(input.model);
      }
      if (method !== 'run' || started) throw new Error('Agent run cannot be repeated');
      started = true;
      if (
        typeof input.durable !== 'boolean' ||
        (input.stepTurn !== undefined &&
          (!isInteger(input.stepTurn) || input.stepTurn < 0 || input.stepTurn >= 40))
      )
        throw new Error('Invalid agent execution configuration');
      // Production hosts combine these two startup reads with the run frame.
      // Consume each once; all later state reads still cross the current fence.
      const bootstrap = input.bootstrap === undefined ? undefined : record(input.bootstrap);
      let nextState = bootstrap === undefined ? undefined : agentState(bootstrap.state);
      let initialRecovery = bootstrap?.recovery;
      if (bootstrap && input.durable !== (initialRecovery !== null))
        throw new Error('Invalid agent recovery bootstrap');
      const remote = async (name: string, params: unknown = null): Promise<unknown> => {
        try {
          return await peer.request(name, params);
        } catch (error) {
          if (error instanceof RpcRemoteError && isModelFailureKind(error.fault.kind))
            throw new RemoteModelFailure(error.fault);
          throw error;
        }
      };
      let prefetchedModel: { messages: string; outcome: unknown } | undefined;
      const recovery: Recovery | undefined = input.durable
        ? {
            load: async () => {
              const result = record(
                initialRecovery === undefined ? await remote('load') : initialRecovery,
              );
              initialRecovery = undefined;
              if (result.deliveryVersion !== null && result.deliveryVersion !== 2)
                throw new Error('Unsupported recovery delivery version');
              recovery!.deliveryVersion = result.deliveryVersion === 2 ? 2 : undefined;
              return checkpoint(result.checkpoint);
            },
            checkpoint: async (saved) => {
              const receipt = record(await remote('checkpoint', saved));
              nextState = agentState(receipt.state);
            },
            run: async <T>(
              key: string,
              operationInput: unknown,
              fn: () => Promise<T>,
            ): Promise<T> => {
              const id = randomUUID();
              const prefetch = /^model:\d+$/.test(key);
              operations.set(id, async (model) => {
                if (prefetch && model === undefined)
                  throw new Error('Prefetched model result missing');
                if (model !== undefined) {
                  if (!prefetch || prefetchedModel) throw new Error('Unexpected model prefetch');
                  prefetchedModel = { messages: JSON.stringify(operationInput), outcome: model };
                }
                try {
                  return await fn();
                } finally {
                  prefetchedModel = undefined;
                }
              });
              try {
                // The same opaque result type is journaled/replayed by Recovery.run on the host.
                return (await remote(prefetch ? 'recoverModelV1' : 'recover', {
                  id,
                  key,
                  input: operationInput,
                })) as T;
              } finally {
                operations.delete(id);
              }
            },
          }
        : undefined;
      const getState: AgentOptions['getState'] = async () => {
        if (nextState !== undefined) {
          const state = nextState;
          nextState = undefined;
          return state;
        }
        return agentState(await remote('state'));
      };
      const action: AgentOptions['action'] = async (input, epoch) =>
        actionResult(await remote('action', { action: input, epoch }));
      return runAgentLoop({
        recovery,
        stepTurn: input.stepTurn,
        getState,
        action,
        event: (kind, text, metadata) =>
          (kind === 'reply' && metadata?.state === 'streaming') ||
          (kind === 'activity' && metadata?.phase === 'thinking')
            ? Promise.resolve(null)
            : remote('event', { kind, text, metadata }),
        tool: async (input) => toolResult(await remote('tool', input)),
        skillOperation: async (input) => toolResult(await remote('skill', input)),
        startComputer: async (input) => toolResult(await remote('computer', input)),
        // The trusted model service validates every request before generation.
        validateMedia: async () => {},
        executeComputer: async ({ call, epoch }) => {
          const result = actionResult(await remote('nativeComputer', { call, epoch }));
          if (!result.jpeg) throw new Error('Screenshot missing');
          return { jpeg: result.jpeg };
        },
        modelRequest: async (messages, _state, modelCallbacks = {}) => {
          if (prefetchedModel) {
            const saved = prefetchedModel;
            prefetchedModel = undefined;
            if (
              modelCallbacks.maxOutputTokens !== undefined ||
              JSON.stringify(messages) !== saved.messages
            )
              throw new Error('Prefetched model input changed');
            const outcome = record(saved.outcome);
            if (outcome.attempt !== 0) throw new Error('Invalid prefetched model attempt');
            if (outcome.ok === true) return modelResult(outcome.value);
            if (outcome.ok !== false) throw new Error('Invalid prefetched model result');
            const fault = parseAgentRpcFault(outcome.fault);
            if (isModelFailureKind(fault.kind)) throw new RemoteModelFailure(fault);
            throw new RpcRemoteError(fault);
          }
          return modelResult(
            await remote('model', {
              id: randomUUID(),
              messages,
              maxOutputTokens: modelCallbacks.maxOutputTokens,
            }),
          );
        },
      });
    },
  });
  return peer;
}
