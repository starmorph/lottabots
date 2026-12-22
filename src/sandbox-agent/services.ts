import { randomUUID } from 'node:crypto';
import type { AgentOptions, ModelCallbacks } from '../../shared/contracts/model.ts';
import type { AgentRpcFault } from '../../shared/contracts/agent-rpc.ts';
import {
  agentMessages,
  checkpoint,
  toolRequest,
  toolUse,
} from '../../shared/contracts/agent-values.ts';
import { isInteger, isRecord, record } from '../../shared/contracts/validation.ts';
import { assertModelMediaBudget } from '../media.ts';
import { executeOpenAIComputer } from '../providers/computer.ts';
import { ModelRequestError } from '../providers/model-failure.ts';
import { AgentRpcPeer, RpcRemoteError } from './peer.ts';
import { modelPresentation } from './presentation.ts';
import { providerReplay } from './replay.ts';

const identifier = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,150}$/.test(value))
    throw new Error('Invalid agent callback ID');
  return value;
};

/** Capabilities belong to this claimed execution, never to guest-supplied identity.
 * The bridge carries no provider/relay/database credentials or storage reservations. */
export function agentServices(options: AgentOptions, replayKey?: string) {
  const replay = providerReplay(replayKey);
  const errors = new Map<string, unknown>();
  const unwrap = (error: unknown): unknown =>
    error instanceof RpcRemoteError && error.fault.id && errors.has(error.fault.id)
      ? errors.get(error.fault.id)
      : error;
  const encodeError = (error: unknown): AgentRpcFault => {
    const original = unwrap(error);
    const id = randomUUID();
    if (errors.size >= 2000) throw new Error('Agent failure limit exceeded');
    errors.set(id, original);
    return {
      id,
      message: original instanceof ModelRequestError ? original.message : 'Agent operation failed.',
      ...(original instanceof ModelRequestError
        ? {
            kind: original.kind,
            ...(original.httpStatus === undefined ? {} : { httpStatus: original.httpStatus }),
          }
        : {}),
    };
  };
  let recoveryActive = false;
  let modelActive = false;
  let activeModelTurn: number | undefined;
  let fallbackTurn = 0;
  type ModelBudget = {
    attempts: number;
    state: 'ready' | 'complete' | 'blocked';
    maxOutputTokens?: number;
    messages?: string;
    epoch?: number;
  };
  const modelBudgets = new Map<number, ModelBudget>();
  const retryable = (error: unknown, budget: ModelBudget): boolean => {
    if (
      !(error instanceof ModelRequestError) ||
      budget.attempts >= 3 ||
      (options.recovery && options.recovery.deliveryVersion !== 2)
    )
      return false;
    if (error.kind === 'output_limit') {
      if (budget.maxOutputTokens === 16384) return false;
      budget.maxOutputTokens = 16384;
      return true;
    }
    return (
      ['transport', 'timeout', 'stream', 'parse'].includes(error.kind) ||
      (error.kind === 'http' && [408, 429, 500, 502, 503, 504].includes(error.httpStatus ?? 0))
    );
  };
  const handle = async (peer: AgentRpcPeer, method: string, value: unknown): Promise<unknown> => {
    const input = record(value);
    switch (method) {
      case 'state':
        return options.getState();
      case 'event': {
        if (
          typeof input.kind !== 'string' ||
          !['reply', 'agent', 'action', 'activity', 'debug'].includes(input.kind) ||
          typeof input.text !== 'string' ||
          input.text.length > 100_000 ||
          (input.metadata !== undefined && !isRecord(input.metadata))
        )
          throw new Error('Invalid agent event');
        // Model presentation belongs to the host. Ignore old guest resets or
        // thinking markers so they cannot overwrite directly streamed progress.
        if (
          (input.kind === 'reply' && input.metadata?.state === 'streaming') ||
          (input.kind === 'activity' && input.metadata?.phase === 'thinking')
        )
          return null;
        return options.event(input.kind, input.text, input.metadata);
      }
      case 'action':
        if (input.epoch !== undefined && !isInteger(input.epoch))
          throw new Error('Invalid action epoch');
        return options.action(input.action, input.epoch);
      case 'tool':
        return options.tool(toolRequest(value));
      case 'skill':
        if (!options.skillOperation) throw new Error('Skill execution unavailable');
        return options.skillOperation(toolRequest(value));
      case 'computer':
        if (!options.startComputer) throw new Error('Computer unavailable');
        return options.startComputer({ callId: identifier(input.callId), reason: input.reason });
      case 'nativeComputer':
        if (input.epoch !== undefined && !isInteger(input.epoch))
          throw new Error('Invalid action epoch');
        return executeOpenAIComputer({
          call: toolUse(input.call),
          epoch: input.epoch,
          action: options.action,
          getState: options.getState,
        });
      case 'load': {
        if (!options.recovery) throw new Error('Recovery unavailable');
        const saved = await options.recovery.load();
        return { checkpoint: saved, deliveryVersion: options.recovery.deliveryVersion ?? null };
      }
      case 'checkpoint': {
        if (!options.recovery) throw new Error('Recovery unavailable');
        const saved = checkpoint(value);
        if (!saved) throw new Error('Checkpoint required');
        replay.verify(saved.messages);
        await options.recovery.checkpoint(saved);
        // The loop reads state immediately after a checkpoint. Return that
        // freshly authorized read with the receipt instead of another RPC.
        return { state: await options.getState() };
      }
      case 'recoverModelV1':
      case 'recover': {
        if (!options.recovery || recoveryActive) throw new Error('Concurrent recovery operation');
        if (
          typeof input.key !== 'string' ||
          !/^(model|tool|observation|attachment):\d{1,3}(?::\d{1,3})?$/.test(input.key)
        )
          throw new Error('Invalid recovery key');
        const id = identifier(input.id);
        const modelKey = /^model:(\d{1,2})$/.exec(input.key);
        const turn = modelKey ? Number(modelKey[1]) : undefined;
        if (
          (input.key.startsWith('model:') && (turn === undefined || turn >= 40)) ||
          (turn !== undefined && options.stepTurn !== undefined && turn !== options.stepTurn) ||
          (method === 'recoverModelV1' && turn === undefined)
        )
          throw new Error('Invalid model recovery turn');
        if (method === 'recoverModelV1') agentMessages(input.input);
        recoveryActive = true;
        try {
          return await options.recovery.run(input.key, input.input, async () => {
            activeModelTurn = turn;
            try {
              if (peer.closed) throw new Error('Agent bridge closed before model execution');
              let model:
                | { ok: true; value: unknown }
                | { ok: false; fault: AgentRpcFault }
                | undefined;
              if (method === 'recoverModelV1') {
                // The journal already reserved this exact transcript. Start its
                // first guarded attempt before the callback roundtrip; the guest
                // still owns retry decisions and the final journal result shape.
                try {
                  if (modelBudgets.get(turn!)?.attempts)
                    throw new Error('Initial model attempt already consumed');
                  model = {
                    ok: true,
                    value: await handle(peer, 'model', { id: randomUUID(), messages: input.input }),
                  };
                } catch (error) {
                  model = { ok: false, fault: encodeError(error) };
                }
              }
              return await peer.request('operation', {
                id,
                ...(model === undefined ? {} : { model: { ...model, attempt: 0 } }),
              });
            } catch (error) {
              throw unwrap(error);
            } finally {
              activeModelTurn = undefined;
            }
          });
        } finally {
          recoveryActive = false;
        }
      }
      case 'model': {
        if (modelActive) throw new Error('Concurrent model request');
        identifier(input.id);
        const messages = agentMessages(input.messages);
        const turn = options.recovery ? activeModelTurn : fallbackTurn;
        if (turn === undefined || turn >= 40)
          throw new Error('Model request requires an active model operation');
        let budget = modelBudgets.get(turn);
        if (!budget) {
          budget = { attempts: 0, state: 'ready' };
          modelBudgets.set(turn, budget);
        }
        if (budget.state !== 'ready' || budget.attempts >= 3)
          throw new Error('Model generation is already settled or its retry budget is exhausted');
        if (input.maxOutputTokens !== budget.maxOutputTokens)
          throw new Error('Invalid model output budget');
        const encodedMessages = JSON.stringify(messages);
        if (budget.messages !== undefined && budget.messages !== encodedMessages)
          throw new Error('Model retry cannot change its transcript');
        const modelAttempt = budget.attempts;
        // Guest state cannot select another provider, model, permission set or bot.
        let presentation: ReturnType<typeof modelPresentation> | undefined;
        modelActive = true;
        try {
          const state = await options.getState();
          if (state.stopped || state.mode !== 'agent')
            throw new Error('Agent authorization changed');
          if (budget.attempts > 0 && state.epoch !== budget.epoch)
            throw new Error('Agent authorization changed before model retry');
          // Enforce the media limit at the provider boundary for every attempt.
          // The guest does not need a separate RPC to authorize this same input.
          const verifiedMessages = replay.verify(messages);
          await assertModelMediaBudget(verifiedMessages);
          budget.messages = encodedMessages;
          budget.epoch = state.epoch;
          budget.attempts++;
          presentation = modelPresentation({
            event: options.event,
            turn,
            modelAttempt,
            debugEnabled: !!state.bot?.debugEnabled,
          });
          const callbacks: ModelCallbacks = {
            maxOutputTokens: budget.maxOutputTokens,
            onTextDelta: presentation.onTextDelta,
            onDiagnostic: presentation.onDiagnostic,
            onToolActivity: presentation.onToolActivity,
            // Usage is provider evidence. The guest cannot edit or suppress it.
            onUsage: async (usage) => {
              try {
                return await options.event('usage', '', { turn, modelAttempt, usage });
              } catch {
                throw new ModelRequestError('callback', { provider: usage.provider, usage });
              }
            },
          };
          const result = replay.sign(
            await options.modelRequest(verifiedMessages, state, callbacks),
          );
          budget.state = 'complete';
          if (!options.recovery) fallbackTurn++;
          return result;
        } catch (error) {
          if (!retryable(error, budget)) budget.state = 'blocked';
          throw error;
        } finally {
          await presentation?.finish();
          modelActive = false;
        }
      }
      default:
        throw new Error('Unknown agent service');
    }
  };
  return { handle, encodeError, unwrap };
}
