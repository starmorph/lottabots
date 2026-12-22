import type { AgentOptions } from '../shared/contracts/model.ts';
import { isRecord } from '../shared/contracts/validation.ts';
import { parseAgentBootstrap } from '../shared/contracts/agent-bootstrap.ts';
import type { WorkerCall, ExecutionResult, SkillPayload } from './recovery/protocol.ts';
import type { executeSkill } from './skills/runner.ts';
type WorkerOptions = {
  taskId: string;
  attemptId: string;
  request: WorkerCall;
  modelRequest: AgentOptions['modelRequest'];
  agentExecutor?: (options: AgentOptions, sandboxId: string) => ReturnType<typeof runAgent>;
  resultWriter?: ResultWriter;
  journalWriter?: JournalWriter;
  skillExecutor?: (input: {
    payload: SkillPayload;
    callId: string;
    authorize: () => Promise<unknown>;
    onUsage: (
      usage: import('../shared/contracts/model.ts').UsageReport,
      turn: number,
    ) => Promise<unknown>;
  }) => ReturnType<typeof executeSkill>;
  wait?: (ms: number) => Promise<unknown>;
  readyTimeoutMs?: number;
  durable?: boolean;
  stepTurn?: number;
  modelConfiguration?: unknown;
  modelIdentity?: { provider: string; model: string };
};
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { runAgent, computerReady } from './agent.ts';
import { OperationFailure } from './recovery/operation-failure.ts';
import { SkillExecutionError } from './skills/runner.ts';
import {
  acknowledgeSkillResult,
  SkillResultAcknowledgementError,
  DurableSkillResultError,
  acknowledgeStoredSkillResult,
  resultReservation,
  skillResultPayload,
  type ResultWriter,
} from './skills/result-delivery.ts';
import { workerRecovery, type JournalWriter } from './recovery/worker.ts';
import { deliverReceipt } from './recovery/delivery.ts';
import {
  AuthorizationChanged,
  logNotExecuted,
  type NotExecutedStep,
} from './skills/not-executed.ts';
import { ModelRequestError } from './providers/model-failure.ts';
import { recoveryModelConfiguration } from './recovery/service.ts';
import type { ResultReservation, ResultReference } from '../shared/contracts/result-outbox.ts';

// Every request is fenced by the dispatched attempt and the one claimed worker.
// Mutations are sent once. Only read-only readiness observations are polled.
export async function executeBotTask({
  taskId: _taskId,
  attemptId,
  request,
  modelRequest,
  agentExecutor,
  skillExecutor,
  resultWriter,
  journalWriter,
  wait = sleep,
  readyTimeoutMs = 240_000,
  durable = false,
  stepTurn,
  modelConfiguration,
  modelIdentity,
}: WorkerOptions): Promise<ExecutionResult> {
  if (
    stepTurn !== undefined &&
    (!durable || !Number.isInteger(stepTurn) || stepTurn < 0 || stepTurn >= 40)
  )
    throw new Error('Invalid durable workflow turn');
  const identity = { attemptId, executionId: randomUUID() };
  const startedAt = performance.now();
  const startupRequests: { operation: string; startMs: number; durationMs: number }[] = [];
  let modelStarted = false;
  const call: WorkerCall = async (op, input = {}) => {
    const started = performance.now();
    if (
      agentExecutor &&
      !modelStarted &&
      op === 'event' &&
      input.kind === 'activity' &&
      isRecord(input.metadata) &&
      input.metadata.phase === 'thinking'
    ) {
      modelStarted = true;
      // Bounded timing metadata only. Never include task inputs, model
      // messages, callback payloads, credentials, or tool results.
      console.log(
        JSON.stringify({
          event: 'agent-startup-timing',
          executionId: identity.executionId,
          durationMs: Math.round(started - startedAt),
          requests: startupRequests,
        }),
      );
    }
    try {
      return await request(op, { ...input, ...identity });
    } finally {
      if (agentExecutor && !modelStarted && startupRequests.length < 32)
        startupRequests.push({
          operation: op,
          startMs: Math.round(started - startedAt),
          durationMs: Math.round(performance.now() - started),
        });
    }
  };
  try {
    const claimed = await call('claim', {
      executionProfileVersion: 1,
      modelSettingsVersion: 2,
      ...(agentExecutor ? { agentBootstrapVersion: 1 } : {}),
      ...(stepTurn === undefined ? {} : { recoveryTurn: stepTurn }),
      ...(durable
        ? {
            durable: true,
            ...(modelConfiguration !== undefined || modelIdentity
              ? {
                  modelConfiguration: recoveryModelConfiguration(
                    modelConfiguration ?? { ...modelIdentity, protocolVersion: 1 },
                  ),
                }
              : {}),
          }
        : {}),
    });
    const bootstrap = agentExecutor ? parseAgentBootstrap(claimed) : undefined;
    if (claimed.settled) return claimed.settled;
    const recovery = durable ? workerRecovery(call, { wait, journalWriter }) : undefined;
    let sandboxId: string | undefined;
    if (agentExecutor) {
      if (!bootstrap)
        await call('agent-workspace', {
          callId: `agent-${identity.executionId}`,
          reason: 'Run this bot’s agent in its sandbox',
        });
      let initialState = bootstrap?.state;
      const deadline = Date.now() + readyTimeoutMs;
      while (true) {
        const state = initialState ?? (await call('context'));
        initialState = undefined;
        if (state.stopped || state.mode !== 'agent')
          throw new Error('Agent sandbox authorization changed before startup');
        if (state.workspace?.ready && state.workspace.sandboxId && !state.workspace.stopped) {
          sandboxId = state.workspace.sandboxId;
          break;
        }
        if (!state.workspace || state.workspace.stopped || Date.now() >= deadline)
          throw new Error('Agent sandbox did not become ready; startup was not retried');
        await wait(1000);
      }
    }
    const options: AgentOptions = {
      recovery,
      retryWait: wait,
      stepTurn,
      getState: () => call('context'),
      action: (action, epoch) => call('action', { action, epoch }),
      event: (kind, text, metadata) =>
        kind === 'usage' && recovery?.deliveryVersion === 2
          ? deliverReceipt(() => call('usage-v2', { kind, text, metadata }), wait)
          : call('event', { kind, text, metadata }),
      tool: (input) => call('tool', input),
      startComputer: async (input) => {
        await call('computer', input);
        const deadline = Date.now() + readyTimeoutMs;
        while (true) {
          const state = await call('context');
          if (computerReady(state)) return { ready: true };
          if (
            !state.desktop ||
            state.desktop.stopped ||
            ['stopped', 'interrupted', 'dispatch-unknown', 'cleanup-needed'].includes(
              state.desktop.status,
            )
          )
            throw new Error(
              'Computer startup ended or is uncertain; it will not be retried automatically',
            );
          if (Date.now() >= deadline)
            throw new Error('Computer did not become ready in time; inspect it before continuing');
          await wait(1000);
        }
      },
      skillOperation: async (input) => {
        if (recovery?.skillStartVersion !== undefined && recovery.skillStartVersion !== 2)
          throw new Error('Unsupported skill intent transport');
        const reservation =
          recovery?.skillStartVersion === 2
            ? await call('skill-start-v2', { callId: input.callId })
            : await call('skill-start', input);
        if (reservation.completed) {
          if (!reservation.result) throw new Error('Missing skill receipt');
          return reservation.result;
        }
        await call('workspace', {
          callId: input.callId,
          reason:
            input.name === 'coding_agent'
              ? 'Run a coding agent in this bot’s sandbox'
              : 'Run commands in this bot’s sandbox',
        });
        const deadline = Date.now() + readyTimeoutMs;
        while (true) {
          const state = await call('context');
          if (state.workspace?.ready) break;
          if (!state.workspace || state.workspace.stopped || Date.now() > deadline)
            throw new Error('Bot sandbox did not become ready; the operation was not retried');
          await wait(1000);
        }
        let payload: SkillPayload;
        let storageReservation: ResultReservation | undefined;
        let step: NotExecutedStep = 'input';
        try {
          payload = await call('skill-input', {
            callId: input.callId,
            ...(reservation.resultStorageVersion === 1 ? { resultStorageVersion: 1 } : {}),
          });
          step = 'executor';
          if (!skillExecutor) throw new Error('Skill executor unavailable');
          const { resultReservation: suppliedReservation, ...executionPayload } = payload;
          payload = executionPayload;
          if (reservation.resultStorageVersion !== undefined || suppliedReservation !== undefined) {
            step = 'reservation';
            if (
              reservation.resultStorageVersion !== undefined &&
              reservation.resultStorageVersion !== 1
            )
              throw new Error('Unsupported result storage version');
            storageReservation = resultReservation(suppliedReservation);
            step = 'preflight';
            if (!resultWriter) throw new Error('Durable result writer unavailable');
            await resultWriter.preflight(storageReservation);
            // Preflight can outlast cancellation or an epoch change. Recheck
            // through the normal task/session authorization boundary before execution.
            step = 'authorization';
            const state = await call('context');
            const changed =
              state.mode !== 'agent'
                ? 'mode'
                : state.stopped
                  ? 'stopped'
                  : !state.workspace?.ready
                    ? 'workspace_not_ready'
                    : state.workspace.stopped
                      ? 'workspace_stopped'
                      : undefined;
            if (changed) throw new AuthorizationChanged(changed);
          }
        } catch (error) {
          logNotExecuted(identity.executionId, input.callId, step, error);
          throw new DurableSkillResultError(
            input.callId,
            'not_executed',
            storageReservation,
            error,
          );
        }
        let result: Record<string, unknown>;
        try {
          result = await skillExecutor({
            payload,
            callId: input.callId,
            authorize: () => call('coding-authorize', { callId: input.callId }),
            onUsage: (usage, turn) =>
              recovery?.deliveryVersion === 2
                ? deliverReceipt(
                    () =>
                      call('usage-v2', {
                        kind: 'usage',
                        text: '',
                        metadata: { turn, codingCallId: input.callId, usage },
                      }),
                    wait,
                  )
                : call('event', {
                    kind: 'usage',
                    text: '',
                    metadata: { turn, codingCallId: input.callId, usage },
                  }),
          });
        } catch (error) {
          // An uncertain execution cannot safely be replayed.
          const failure =
            error instanceof SkillExecutionError
              ? error
              : new SkillExecutionError('input preparation');
          await call('skill-finish', {
            callId: input.callId,
            uncertain: true,
            failureStage: failure.stage,
            exitCode: failure.exitCode,
            httpStatus: failure.httpStatus,
            error: failure.message,
          }).catch(() => {});
          throw failure;
        }
        // Durable storage is independent of the public application callback.
        // Keep storage failures outside executor uncertainty handling: the
        // command has already returned and must never be run again.
        if (storageReservation) {
          let reference: ResultReference;
          try {
            if (!resultWriter) throw new Error('Durable result writer unavailable');
            reference = await resultWriter.save(
              storageReservation,
              skillResultPayload(result, storageReservation),
            );
            if (reference.id !== storageReservation.id || !/^[a-f0-9]{64}$/.test(reference.digest))
              throw new Error('Invalid stored result reference');
          } catch (error) {
            throw new DurableSkillResultError(
              input.callId,
              'save_unconfirmed',
              storageReservation,
              error,
            );
          }
          return acknowledgeStoredSkillResult(call, input.callId, reference, wait);
        }
        // Older servers retain their single-shot or idempotent receipt protocol.
        return acknowledgeSkillResult(
          call,
          input.callId,
          result,
          reservation.acknowledgementVersion,
          wait,
        );
      },
      modelRequest,
    };
    const text =
      agentExecutor && sandboxId
        ? await agentExecutor(options, sandboxId)
        : await runAgent(options);
    if (typeof text !== 'string') return text;
    await call('finish', { text });
    return stepTurn === undefined ? { text } : { done: true, text };
  } catch (error) {
    await call('finish', {
      error: true,
      text: error instanceof Error ? error.message : String(error),
      ...(error instanceof OperationFailure ? { operationFailure: error.details } : {}),
      ...(error instanceof ModelRequestError
        ? {
            modelFailure: {
              kind: error.kind,
              ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
            },
          }
        : {}),
      ...(error instanceof DurableSkillResultError
        ? {
            resultFailure: {
              callId: error.callId,
              state: error.state,
              ...(error.resultId === undefined ? {} : { resultId: error.resultId }),
              ...(error.digest === undefined ? {} : { digest: error.digest }),
            },
          }
        : error instanceof SkillResultAcknowledgementError
          ? {
              resultAcknowledgementFailure: {
                callId: error.callId,
                ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
              },
            }
          : {}),
    }).catch(() => {});
    throw error;
  }
}
