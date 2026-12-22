import { testProviderConnection } from './providers/connection-test.ts';
import { createProjectSandbox, confirmProjectDrive } from './project-drives/sandbox.ts';
import { desktopStartupObserver } from './workspace/desktop-startup.ts';
import { inspectDrive, type driveRequest } from './project-drives/reader.ts';
import { consumeDesktopExec } from './workspace/desktop-exec.ts';
import {
  resolveCredentialAllocation,
  assertUncredentialedGroup,
} from './credentials/allocation.ts';
import type { Skill } from './skills/catalog.ts';
import type { WorkspaceFile } from './recovery/protocol.ts';
type WorkspaceContext = {
  sandboxAllocation?: unknown;
  stopped: boolean;
  expiresAt: number;
  publicUrl: string;
  token: string;
  computerRequested: boolean;
};
function sandboxSourceKind() {
  const source = sandboxSourceConfig();
  return source && 'snapshotId' in source ? 'snapshot' : source ? 'prebuilt' : 'base';
}
import {
  diagnoseComputerProtocol,
  diagnoseDesktopInput,
} from './providers/protocol-diagnostics.ts';
import { verifyModelTools } from './providers/tool-diagnostics.ts';
import { executeSkill, prepareWorkspace } from './skills/runner.ts';
import { executeCodingAgent } from './coding/runner.ts';
import { task, flow } from '@renderinc/sdk/workflows';
import { readFile, appendFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { sandboxClient } from './render.ts';
import { modelRequest } from './agent.ts';
import {
  inspectProjectedIdentity,
  verifyOpenAIIdentity,
} from './providers/identity-diagnostics.ts';
import { executeBotTask } from './task-worker.ts';
import {
  executeSandboxAgent,
  prepareSandboxAgent,
  sandboxAgentEnabled,
} from './sandbox-agent/runner.ts';
import { persistResult, probeResult } from './results/writer.ts';
import { persistRecoveryPayload } from './results/journal-writer.ts';
import { verifyResultStorage } from './results/diagnostics.ts';
import { verifyRecoveryStorage } from './results/journal-diagnostics.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { relay } from './worker-relay.ts';
export { relay } from './worker-relay.ts';
import { modelAuthConfigured } from './providers/credentials.ts';
import { taskReplayKey } from './sandbox-agent/replay.ts';
import { sandboxSourceConfig, resolveSandboxSource } from './sandbox-source.ts';
import { runDurableBotFlow } from './durable-flow.ts';

// Register diagnostic tasks even while provider setup is incomplete. The model
// transport validates credentials when invoked, inside the claimed task's
// error/finish boundary; registration never reads or exchanges an identity token.

task(
  {
    name: 'verify-recovery-storage',
    timeoutSeconds: 180,
    retry: { maxRetries: 0, waitDurationMs: 1000 },
  },
  async (_ctx, taskId: string, attemptId: string) => verifyRecoveryStorage(taskId, attemptId),
);

task(
  {
    name: 'verify-result-storage',
    timeoutSeconds: 120,
    retry: { maxRetries: 0, waitDurationMs: 1000 },
  },
  async (_ctx, reservation: unknown) => verifyResultStorage(reservation),
);

task(
  {
    name: 'verify-model-tools',
    timeoutSeconds: 120,
    retry: { maxRetries: 0, waitDurationMs: 1000 },
  },
  async (_ctx, target?: unknown) => {
    if (target === undefined) return verifyModelTools();
    if (target !== 'claude-sonnet-5-5') throw new Error('Unsupported model probe');
    return verifyModelTools({ selection: { provider: 'anthropic', model: target } });
  },
);

task(
  {
    name: 'diagnose-computer-protocol',
    timeoutSeconds: 210,
    retry: { maxRetries: 0, waitDurationMs: 1000 },
  },
  async (_ctx, target?: unknown) => {
    if (target === undefined) return diagnoseComputerProtocol();
    if (target !== 'desktop-input') throw new Error('Unsupported computer probe');
    return diagnoseDesktopInput();
  },
);

const quote = (value: string) => `'${String(value).replaceAll("'", "'\\''")}'`;

const relayRequest = relay;

for (const name of ['inspect-drive', 'edit-drive'])
  task(
    { name, timeoutSeconds: 50, retry: { maxRetries: 0, waitDurationMs: 1000 } },
    async (_ctx, id: string, scope?: unknown) => {
      if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid drive request');
      const route = `drive-reads/${id}`;
      const claim = await relay<{ sandboxId: string; request: ReturnType<typeof driveRequest> }>(
        route,
        'claim',
        {},
        scope,
      );
      if (
        (name === 'edit-drive') !==
        (claim.request.mode === 'upload' ||
          claim.request.mode === 'edit' ||
          claim.request.mode === 'create')
      )
        throw new Error('Drive operation mismatch');
      const result = await inspectDrive(claim.sandboxId, claim.request).catch(() => ({
        failed: true,
      }));
      await relay(route, 'complete', result, scope);
      return { done: true };
    },
  );
// Setup-only task. Never return the JWT, headers, other claims, or env values.
// Decoding a claim is not authentication: OpenAI verifies it at token exchange.
task(
  {
    name: 'inspect-openai-identity',
    timeoutSeconds: 30,
    retry: { maxRetries: 0, waitDurationMs: 1000 },
  },
  async () =>
    inspectProjectedIdentity({
      expectedIssuer: `https://oidc.render.com/${process.env.RENDER_WORKFLOW_WORKSPACE_ID ?? process.env.RENDER_WORKSPACE_ID}`,
    }),
);
task(
  {
    name: 'test-provider-connection',
    timeoutSeconds: 360,
    retry: { maxRetries: 0, waitDurationMs: 1000 },
  },
  async (_ctx, input: unknown) => testProviderConnection(input),
);
task(
  {
    name: 'verify-openai-identity',
    timeoutSeconds: 45,
    retry: { maxRetries: 0, waitDurationMs: 1000 },
  },
  async () => verifyOpenAIIdentity(),
);
task(
  {
    name: 'start-workspace',
    timeoutSeconds: 3900,
    retry: { maxRetries: 0, waitDurationMs: 1000 },
  },
  async (_ctx, sessionId: string, scope?: unknown) => {
    const relay = <T = WorkspaceContext>(id: string, op = '', value?: unknown) =>
      relayRequest<T>(id, op, value, scope);
    const { projectDriveId, projectDriveBotId } = await relay<{
      projectDriveId?: string;
      projectDriveBotId?: string;
    }>(sessionId, 'claim', {
      projectDriveVersion: 1,
      kind: 'desktop',
      executionId: randomUUID(),
    });
    const config = await relay(sessionId),
      sandboxes = sandboxClient();
    if (config.stopped) return { stopped: true };
    const seconds = Math.max(60, Math.ceil((config.expiresAt - Date.now()) / 1000));
    let sandboxId,
      cleanupError = false,
      createAttempted = false;
    try {
      const image = config.sandboxAllocation
        ? await resolveCredentialAllocation(sandboxes, config.sandboxAllocation)
        : await resolveSandboxSource(sandboxes, sandboxSourceConfig(), {
            projectDrive: !!projectDriveId,
          });
      if (!config.sandboxAllocation) {
        const group = await assertUncredentialedGroup(
          sandboxes,
          'sandboxGroupId' in image.create ? image.create.sandboxGroupId : undefined,
        );
        Object.assign(image.create, { sandboxGroupId: group });
      }
      // Source lookup can take time. Recheck the current task/desktop fence before creation.
      if ((await relay(sessionId)).stopped) return { stopped: true };
      createAttempted = true;
      const options = {
        plan: process.env.SANDBOX_PLAN || '2c-4g',
        timeoutSeconds: seconds,
        networkPolicy: { type: 'allow-all' as const },
      };
      const sandbox = projectDriveId
        ? await createProjectSandbox(projectDriveId, image.create, options)
        : await sandboxes.create({ ...image.create, ...options });
      sandboxId = sandbox.id;
      // Persist ID before readiness/upload; never retry an uncertain create.
      console.log(
        JSON.stringify({ event: 'sandbox-created', sessionId, sandboxId, image: image.receipt }),
      );
      await mkdir(new URL('../.state/', import.meta.url), {
        recursive: true,
        mode: 0o700,
      });
      await appendFile(
        new URL('../.state/worker-sandboxes.jsonl', import.meta.url),
        JSON.stringify({ sessionId, sandboxId, image: image.receipt }) + '\n',
        { mode: 0o600 },
      );
      if ((await relay(sessionId, 'sandbox', { sandboxId })).stopped)
        return { sandboxId, stopped: true };
      const deadline = Date.now() + 120_000;
      while (true) {
        const s = await sandboxes.get(sandboxId);
        if (s.status === 'running') {
          confirmProjectDrive(s, projectDriveId);
          break;
        }
        if (['errored', 'terminated'].includes(s.status) || Date.now() > deadline)
          throw new Error(`Sandbox failed to become ready: ${s.status}`);
        await sleep(1000);
      }
      const workspace = await relay<{ skills: Skill[]; files?: WorkspaceFile[] }>(
        sessionId,
        'workspace-files',
      );
      await prepareWorkspace(
        sandboxes,
        sandboxId,
        workspace.skills,
        workspace.files,
        !!projectDriveId,
        projectDriveBotId,
      );
      if (sandboxAgentEnabled()) await prepareSandboxAgent({ sandboxes, sandboxId });
      await relay(sessionId, 'workspace-ready', {});
      // Sandbox allocation and skill availability do not start a desktop.
      while (true) {
        const current = await relay(sessionId);
        if (current.stopped || Date.now() >= current.expiresAt) break;
        if (!current.computerRequested) {
          await sleep(1000);
          continue;
        }
        for (const name of ['bootstrap.sh', 'startup.sh', 'bridge.py', 'welcome.html']) {
          await sandboxes.upload(
            sandboxId,
            `/tmp/computer-lab-${name}`,
            await readFile(new URL(`../desktop/${name}`, import.meta.url)),
          );
        }
        await sandboxes.upload(
          sandboxId,
          '/tmp/computer-lab-config.json',
          JSON.stringify({
            url: config.publicUrl,
            sessionId,
            token: config.token,
            expiresAt: config.expiresAt,
          }),
        );
        await relay(sessionId, 'event', {
          kind: 'system',
          text:
            image.receipt.mode === 'snapshot'
              ? 'Starting the computer from its prepared snapshot…'
              : image.receipt.mode === 'prebuilt'
                ? 'Starting the computer from its prepared image…'
                : 'Installing Chromium and the virtual desktop. First boot takes a few minutes.',
        });
        const stream = await sandboxes.exec(
          sandboxId,
          `timeout -k 10 ${seconds} bash ${quote('/tmp/computer-lab-bootstrap.sh')}`,
        );
        const startup = desktopStartupObserver();
        const result = await consumeDesktopExec(stream, {
          sessionId,
          sandboxId,
          readState: () => relay<unknown>(sessionId),
          output: async (data) => {
            const failure = startup.consume(data);
            if (failure) {
              console.log(
                JSON.stringify({ event: 'desktop_startup_failed', sessionId, ...failure }),
              );
              await relay(sessionId, 'event', {
                kind: 'error',
                text: `Desktop startup failed during ${failure.stage.replaceAll('_', ' ')} (exit ${failure.exitCode}).`,
              });
            }
            // Untrusted process output may contain credentials; forward only known markers.
            if (data.includes('COMPUTER_LAB_BOOTSTRAP_READY'))
              await relay(sessionId, 'event', {
                kind: 'system',
                text: 'Desktop installed. Connecting the live viewer…',
              });
            else {
              for (const marker of data.matchAll(
                /COMPUTER_LAB_(?:FRAME_RETRY|COMMAND_RETRY|CONTACT_LOST|RELAY_ENDED) [A-Za-z0-9]+/g,
              ))
                console.log(JSON.stringify({ sessionId, bridge: marker[0] }));
            }
          },
        });
        if (result.stopped) break;
        const exit = result.exitCode;
        const state = await relay(sessionId);
        if (!state.stopped && ![0, 124].includes(exit ?? -1))
          throw new Error(
            startup.failure
              ? `Desktop startup failed during ${startup.failure.stage.replaceAll('_', ' ')} (exit ${startup.failure.exitCode})`
              : `Desktop process exited with code ${exit ?? 'unknown'}`,
          );
        break;
      }
      return { sandboxId };
    } catch (error) {
      await relay(sessionId, 'event', {
        kind: 'error',
        text: `Desktop setup ended: ${error instanceof Error ? error.message : String(error)}`,
      }).catch(() => {});
      throw error;
    } finally {
      if (createAttempted && !sandboxId) cleanupError = true;
      if (sandboxId) {
        try {
          await sandboxes.terminate(sandboxId);
          console.log(JSON.stringify({ event: 'sandbox-terminated', sandboxId }));
        } catch {
          cleanupError = true;
          console.error(JSON.stringify({ event: 'cleanup-unconfirmed', sandboxId }));
        }
      }
      await relay(sessionId, 'stopped', { error: cleanupError, createAttempted }).catch(() => {});
    }
  },
);

task(
  {
    name: 'run-bot',
    timeoutSeconds: 1200,
    retry: { maxRetries: 0, waitDurationMs: 1000 },
  },
  async (_ctx, taskId: string, attemptId: string, scope?: unknown) =>
    executeBotTask({
      taskId,
      attemptId,
      modelRequest,
      ...(sandboxAgentEnabled()
        ? {
            agentExecutor: (options, sandboxId) =>
              executeSandboxAgent({
                options,
                sandboxId,
                sandboxes: sandboxClient(),
                replayKey: taskReplayKey(taskId),
              }),
          }
        : {}),
      resultWriter: { preflight: probeResult, save: persistResult },
      journalWriter: persistRecoveryPayload,
      durable: true,
      skillExecutor: (input) =>
        input.payload.operation.name === 'coding_agent'
          ? executeCodingAgent({ sandboxes: sandboxClient(), ...input })
          : executeSkill({ sandboxes: sandboxClient(), ...input }),
      request: (op, input) => relay(`tasks/${taskId}`, op, input, scope),
    }),
);

// The local runner supports tasks only. The versioned hosted flow checkpoints
// each completed turn; DB receipts fence an interrupted step before any effect.
if (process.env.RENDER_USE_LOCAL_DEV !== 'true')
  flow(
    { name: 'run-bot-durable-v1', timeoutSeconds: 1200 },
    async (ctx, taskId: string, attemptId: string, scope: unknown = null) =>
      runDurableBotFlow(
        ctx,
        { taskId, attemptId, scope },
        async (taskId, attemptId, scope, stepTurn) => {
          const result = await executeBotTask({
            taskId,
            attemptId,
            modelRequest,
            ...(sandboxAgentEnabled()
              ? {
                  agentExecutor: (options, sandboxId) =>
                    executeSandboxAgent({
                      options,
                      sandboxId,
                      sandboxes: sandboxClient(),
                      replayKey: taskReplayKey(taskId),
                    }),
                }
              : {}),
            resultWriter: { preflight: probeResult, save: persistResult },
            journalWriter: persistRecoveryPayload,
            durable: true,
            stepTurn,
            skillExecutor: (input) =>
              input.payload.operation.name === 'coding_agent'
                ? executeCodingAgent({ sandboxes: sandboxClient(), ...input })
                : executeSkill({ sandboxes: sandboxClient(), ...input }),
            request: (op, input) => relay(`tasks/${taskId}`, op, input, scope),
          });
          return { done: result.done === true, blocked: result.blocked === true };
        },
      ),
  );

task({ name: 'health', retry: { maxRetries: 0, waitDurationMs: 1000 } }, async () => ({
  ok: true,
  provider: process.env.MODEL_PROVIDER || 'anthropic',
  modelConfigured: modelAuthConfigured(),
  sandboxImage: sandboxSourceKind(),
  agentRuntime: sandboxAgentEnabled() ? 'sandbox' : 'workflow',
}));
