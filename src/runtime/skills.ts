import { authorizeMultiplayerExecution } from './multiplayer-isolation.ts';
import { readActionPolicy, reviewAction } from '../approvals/service.ts';
import { sharedTools } from '../../shared/contracts/execution-profile.ts';
import { taskModel } from '../providers/configuration.ts';
import { gitCapability } from '../github/capability.ts';
import { createHash } from 'node:crypto';
import { commandResultPreview, parseOutputCapture } from '../../shared/contracts/command-output.ts';
import { codingInput } from '../../shared/contracts/coding.ts';
import { effectiveToolPolicy } from '../../shared/contracts/tool-capability.ts';
import { isInteger, isJsonValue, isRecord, record } from '../../shared/contracts/validation.ts';
import { assertNotQuarantined } from '../recovery/service.ts';
import { displayText, optionalString, stringValue, toolInput, workerInput } from '../input.ts';
import type { Lab } from '../lab.ts';
import { Session } from '../session.ts';
import type { Skill } from '../skills/catalog.ts';
import { normalizeInstall, SKILLS_CLI_VERSION } from '../skills/catalog.ts';
import { text } from '../store.ts';
import { loadResult, reserveResult } from '../results/storage.ts';
type Context = Pick<
  Lab,
  | 'authorizeWorkspaceStart'
  | 'store'
  | 'files'
  | 'authorizeRun'
  | 'requireTool'
  | 'session'
  | 'sessions'
  | 'authorizeTask'
  | 'stop'
  | 'atomic'
  | 'pause'
  | 'config'
  | 'connections'
  | 'deps'
>;
export async function workspaceFiles(
  this: Context,
  s: Session,
): Promise<{ files?: { path: string; base64: string }[] | undefined; skills: Skill[] }> {
  if (s.stopped) throw new Error('Sandbox ended');
  await this.authorizeWorkspaceStart(s);
  const bot = await this.store.bot(s.botId);
  const enabled = s.createdForTaskId
    ? effectiveToolPolicy(await this.store.task(s.createdForTaskId), bot)
    : bot.enabledTools;
  return {
    skills: await this.store.skills(s.botId, true),
    ...(enabled.includes('files') ? { files: await this.files.snapshot(s.botId) } : {}),
  };
}
export async function skillStart(
  this: Context,
  taskId: string,
  value: unknown,
): Promise<
  | { completed: true; result: unknown }
  | { completed: false; acknowledgementVersion: 1; resultStorageVersion?: 1 }
> {
  const input = toolInput(value);
  const task = await this.authorizeRun(taskId, input);
  text(input.callId, 'Tool call ID', 150);
  await this.requireTool(task, input.name);
  let args;
  if (input.name === 'install_skill') args = normalizeInstall(input.args || {});
  else if (input.name === 'run_skill') {
    const skill = (await this.store.skills(task.botId)).find((s) => s.name === input.args?.skill);
    if (!skill) throw new Error('Skill is not installed for this bot');
    args = { skill: skill.name, command: text(input.args.command, 'Skill command', 8000) };
  } else if (input.name === 'run_command') {
    args = { command: text(input.args.command, 'Command', 8000) };
  } else if (input.name === 'coding_agent') {
    const shared = sharedTools(task);
    if (shared && input.args?.agent !== undefined)
      throw new Error('This task uses the shared coding runner');
    args = codingInput(shared ? { ...input.args, agent: 'builtin' } : input.args);
    if (!shared && args.agent === 'builtin')
      throw new Error('Shared coding requires a new execution profile');
    const provider = args.agent === 'codex' ? 'openai' : 'anthropic';
    if (!shared && provider !== taskModel(task).provider)
      throw new Error('This coding agent requires its matching model provider to be configured.');
    // Existing routine budgets account for the parent model only.
    const root = task.rootId && task.rootId !== task.id ? await this.store.task(task.rootId) : task;
    if (root.routine?.kind === 'scheduled')
      throw new Error('Coding agents are not available for scheduled runs or their handoffs.');
  } else throw new Error('Unknown sandbox operation');
  const hash = createHash('sha256')
    .update(JSON.stringify({ name: input.name, args }))
    .digest('hex');
  const previous = await this.store.skillOperation(taskId, input.callId);
  if (previous) {
    if (previous.hash !== hash) throw new Error('Skill call ID was reused with different inputs');
    if (previous.status === 'completed') {
      if (previous.resultId) {
        const saved = await loadResult(this.store, previous.resultId, { includeFiles: false });
        if (!saved || saved.identity.taskId !== taskId || saved.identity.callId !== input.callId)
          throw new Error('Saved skill result is unavailable');
        return {
          completed: true,
          result: {
            ...record(previous.result),
            ...commandResultPreview(saved.result, {
              taskId,
              resultId: saved.id,
              digest: saved.digest,
            }),
          },
        };
      }
      return { completed: true, result: previous.result };
    }
    throw new Error('Skill operation is pending or uncertain; it will not be repeated');
  }
  const blocked = await reviewAction(this.store, task, { ...input, args });
  if (blocked) return { completed: true, result: blocked };
  await this.store.saveSkillOperation({
    taskId,
    callId: input.callId,
    hash,
    name: input.name,
    args,
    status: 'reserved',
    reviewPolicyVersion: (await readActionPolicy(this.store, task.botId)).version,
    attemptId: input.attemptId,
    executionId: input.executionId,
  });
  return {
    completed: false,
    acknowledgementVersion: 1,
    ...(this.config.durableResultStorage ? { resultStorageVersion: 1 as const } : {}),
  };
}
export async function skillInput(this: Context, taskId: string, value: unknown) {
  const raw = workerInput(value),
    input: ReturnType<typeof workerInput> & { callId: string } = {
      ...raw,
      callId: stringValue(raw.callId, 'Tool call ID'),
    };
  const task = await this.authorizeRun(taskId, input),
    op = await this.store.skillOperation(taskId, input.callId);
  if (this.config.durableResultStorage && input.resultStorageVersion !== 1)
    throw new Error('This worker must support durable command results before executing commands');
  if (!op || op.status !== 'reserved' || !task.sessionId)
    throw new Error('Skill operation unavailable');
  if (op.attemptId !== input.attemptId || op.executionId !== input.executionId)
    throw new Error('Skill operation is stale');
  await this.requireTool(task, op.name);
  if ((op.reviewPolicyVersion ?? 0) !== (await readActionPolicy(this.store, task.botId)).version)
    throw new Error('Action rules changed before execution. Request a new action.');
  const s = this.session(task.sessionId);
  await this.authorizeTask(s, taskId, task.desktopEpoch);
  if (!s.workspaceReady || s.skillBusy)
    throw new Error('Sandbox is not ready or a skill command is still in flight');
  if (!input.attemptId || !input.executionId || !isInteger(task.desktopEpoch))
    throw new Error('Skill operation is stale');
  // Record the boundary before releasing any command payload to the worker.
  // An agent-only sandbox may resume chat; a command-capable invocation may not.
  if (task.agentWorkspace && !task.agentWorkspace.usedTools)
    await this.store.saveTask({
      ...task,
      agentWorkspace: { ...task.agentWorkspace, usedTools: true },
    });
  const resultReservation = this.config.durableResultStorage
    ? await reserveResult(this.store, {
        taskId,
        callId: input.callId,
        attemptId: input.attemptId,
        executionId: input.executionId,
        sessionId: s.id,
        desktopEpoch: task.desktopEpoch,
        ...(task.authorization ? { authorization: task.authorization } : {}),
      })
    : undefined;
  if (resultReservation) op.resultId = resultReservation.id;
  s.skillBusy = { taskId, callId: input.callId };
  op.gitGrants =
    op.name === 'install_skill' || (await this.store.bot(task.botId)).multiplayerExecution
      ? []
      : ((await this.connections?.gitGrants(task.botId, this.config.tenantScope)) ?? []);
  await this.store.saveSkillOperation({ ...op, status: 'running', sessionId: s.id });
  const repositories =
    op.gitGrants.length && this.connections
      ? await this.connections.gitRepositories(task.botId, op.gitGrants, {
          ...this.config.tenantScope,
          authorize: async () => {
            await this.authorizeRun(taskId, input);
            await this.authorizeTask(s, taskId, task.desktopEpoch);
          },
        })
      : [];
  await this.authorizeRun(taskId, input);
  await this.authorizeTask(s, taskId, task.desktopEpoch);
  return {
    ...(resultReservation ? { resultReservation } : {}),
    ...(repositories.length
      ? {
          git: {
            baseUrl: `${this.config.publicUrl.replace(/\/$/, '')}/bridge/${s.id}/git/${taskId}/${input.callId}`,
            token: gitCapability(s, op),
            repositories,
          },
        }
      : {}),
    modelConfiguration: taskModel(task),
    operation: op,
    sessionId: s.id,
    sandboxId: s.sandboxId,
    ...(effectiveToolPolicy(task, await this.store.bot(task.botId)).includes('files')
      ? { files: await this.files.snapshot(task.botId) }
      : {}),
    skills: await this.store.skills(task.botId, true),
    attachments: await Promise.all(
      task.artifactIds.map(async (id: string) => {
        const a = await this.store.artifact(id, true);
        return { id: a.id, name: a.name, base64: a.content.toString('base64') };
      }),
    ),
  };
}
export async function codingAuthorize(this: Context, taskId: string, value: unknown) {
  const input = workerInput(value);
  const task = await this.authorizeRun(taskId, input);
  const op = await this.store.skillOperation(taskId, stringValue(input.callId, 'Call ID'));
  if (
    !op ||
    op.name !== 'coding_agent' ||
    op.status !== 'running' ||
    op.attemptId !== input.attemptId ||
    op.executionId !== input.executionId ||
    !op.sessionId
  )
    throw new Error('Coding operation is no longer active');
  await this.requireTool(task, 'coding_agent');
  if ((op.reviewPolicyVersion ?? 0) !== (await readActionPolicy(this.store, task.botId)).version)
    throw new Error('Action rules changed during coding. This run cannot continue.');
  const s = this.session(op.sessionId);
  await this.authorizeTask(s, taskId, task.desktopEpoch);
  if (s.skillBusy?.taskId !== taskId || s.skillBusy.callId !== input.callId)
    throw new Error('Coding operation changed');
  return { authorized: true };
}
/** Hash the exact JSON result, independent of object key order and transport identity. */
function resultDigest(input: Record<string, unknown>): string {
  const payload = Object.fromEntries(
    Object.entries(input).filter(
      ([key, value]) =>
        !['attemptId', 'executionId', 'callId'].includes(key) && value !== undefined,
    ),
  );
  if (!isJsonValue(payload)) throw new Error('Skill result must contain JSON data');
  return createHash('sha256')
    .update(
      JSON.stringify(payload, (_key: string, value: unknown) =>
        isRecord(value)
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, value[key]]),
            )
          : value,
      ),
    )
    .digest('hex');
}

type FinishDecision =
  | { kind: 'settled'; result: unknown; release?: Session }
  | { kind: 'uncertain'; session: Session; stage: string | null };

export async function skillFinish(this: Context, taskId: string, value: unknown): Promise<unknown> {
  const raw = workerInput(value),
    input: ReturnType<typeof workerInput> & { callId: string } = {
      ...raw,
      callId: stringValue(raw.callId, 'Tool call ID'),
    };
  if (!input.attemptId || !input.executionId) throw new Error('Skill operation is stale');
  const digest = resultDigest(input);
  const decision = await this.atomic(async (): Promise<FinishDecision> => {
    // Read and recheck the receipt under the same transaction as all result effects.
    await this.deps.assertMembership?.();
    const op = await this.store.skillOperation(taskId, input.callId);
    if (
      !op ||
      op.taskId !== taskId ||
      op.callId !== input.callId ||
      op.attemptId !== input.attemptId ||
      op.executionId !== input.executionId
    )
      throw new Error('Skill operation is stale');
    const task = await this.store.task(taskId);
    await authorizeMultiplayerExecution(this.deps, await this.store.bot(task.botId), task);
    assertNotQuarantined(task);
    if (
      task.deletedAt ||
      (this.config.tenantScope &&
        (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
          (key) => task.authorization?.[key] !== this.config.tenantScope?.[key],
        ))
    )
      throw new Error('Bot Hub authorization changed');
    if (op.status === 'completed' || op.status === 'failed') {
      if (task.attemptId !== input.attemptId || task.executionId !== input.executionId)
        throw new Error('Skill operation is stale');
      if (op.resultAcknowledgement?.version !== 1 || op.resultAcknowledgement.digest !== digest)
        throw new Error('Skill result acknowledgement does not match its receipt');
      await this.store.bot(task.botId);
      await this.deps.assertMembership?.();
      return { kind: 'settled', result: op.result, release: this.sessions.get(op.sessionId ?? '') };
    }
    if (op.status !== 'running') throw new Error('Skill operation is stale');
    const session = this.session(stringValue(op.sessionId, 'Skill session ID'));
    if (session.skillBusy?.taskId !== taskId || session.skillBusy.callId !== input.callId)
      return { kind: 'settled', result: { ignored: true } };
    if (input.uncertain) {
      const stages = [
        'input preparation',
        'input upload',
        'command dispatch',
        'command stream',
        'command exit',
        'result download',
        'result validation',
        'result acknowledgement',
      ];
      const stage =
        typeof input.failureStage === 'string' && stages.includes(input.failureStage)
          ? input.failureStage
          : null;
      const failure = stage
        ? {
            stage,
            ...(isInteger(input.exitCode) ? { exitCode: input.exitCode } : {}),
            ...(isInteger(input.httpStatus) && input.httpStatus >= 100 && input.httpStatus <= 599
              ? { httpStatus: input.httpStatus }
              : {}),
          }
        : undefined;
      // Reserve cleanup before leaving the transaction; a concurrent success must
      // not commit while this uncertain execution is being stopped.
      await this.store.saveSkillOperation({
        ...op,
        status: 'uncertain',
        ...(failure ? { failure } : {}),
      });
      await this.deps.assertMembership?.();
      return { kind: 'uncertain', session, stage };
    }
    if (task.attemptId !== input.attemptId || task.executionId !== input.executionId)
      throw new Error('Skill operation is stale');
    if (task.status !== 'running' || session.stopped || session.epoch !== task.desktopEpoch) {
      await this.store.saveSkillOperation({ ...op, status: 'interrupted' });
      await this.deps.assertMembership?.();
      return { kind: 'settled', result: { ignored: true }, release: session };
    }
    try {
      await this.requireTool(task, op.name);
    } catch {
      await this.store.saveSkillOperation({ ...op, status: 'interrupted' });
      await this.deps.assertMembership?.();
      return { kind: 'settled', result: { ignored: true }, release: session };
    }
    await this.authorizeRun(taskId, input);
    await this.authorizeTask(session, taskId, task.desktopEpoch);
    if (input.error) {
      const result = {
        error: displayText(input.error).slice(0, 1000),
        stdout: displayText(input.stdout || ''),
        ...(input.outputCapture === undefined
          ? {}
          : { outputCapture: parseOutputCapture(input.outputCapture) }),
        stderr: displayText(input.stderr || ''),
        ...(isInteger(input.exitCode) ? { exitCode: input.exitCode } : {}),
      };
      await this.store.saveSkillOperation({
        ...op,
        status: 'failed',
        result,
        resultAcknowledgement: { version: 1, digest },
      });
      await this.deps.assertMembership?.();
      return { kind: 'settled', result, release: session };
    }
    if (input.files !== undefined) {
      await this.requireTool(task, 'write_file');
      await this.files.replace(task.botId, input.files);
    } else if (effectiveToolPolicy(task, await this.store.bot(task.botId)).includes('files'))
      throw new Error('Sandbox did not return its durable files; changes were not confirmed');
    let result;
    if (op.name === 'install_skill') {
      const skills = await this.store.installSkills(task.botId, input.skills, {
        source: op.args.source,
        cliVersion: SKILLS_CLI_VERSION,
        taskId,
        callId: input.callId,
      });
      result = {
        skills,
        message: 'Installed in this bot’s sandbox and saved for future sandbox restarts.',
      };
    } else {
      const outputs = input.outputs || [];
      if (!Array.isArray(outputs) || outputs.length > 8) throw new Error('Too many output files');
      let total = 0;
      const artifacts = [];
      for (const rawOutput of outputs) {
        const output = record(rawOutput);
        if (typeof output.base64 !== 'string') throw new Error('Invalid output file');
        const bytes = Buffer.from(output.base64, 'base64');
        total += bytes.length;
        if (total > 8_000_000) throw new Error('Output file budget exceeded');
        artifacts.push(
          await this.store.saveArtifact({
            name: stringValue(output.name, 'Output name'),
            content: bytes,
            mime: optionalString(output.mime, 'Output MIME type'),
            botId: task.botId,
            taskId,
          }),
        );
      }
      if (artifacts.length)
        await this.store.chat(task.botId, 'artifact', 'Saved skill outputs', {
          taskId,
          artifactIds: artifacts.map((a) => a.id),
        });
      result = {
        stdout: displayText(input.stdout || ''),
        ...(input.outputCapture === undefined
          ? {}
          : { outputCapture: parseOutputCapture(input.outputCapture) }),
        stderr: displayText(input.stderr || ''),
        ...(isInteger(input.exitCode) ? { exitCode: input.exitCode } : {}),
        artifacts,
      };
    }
    await this.store.saveSkillOperation({
      ...op,
      status: 'completed',
      result,
      resultAcknowledgement: { version: 1, digest },
    });
    await this.deps.assertMembership?.();
    return { kind: 'settled', result, release: session };
  });
  if (decision.kind === 'uncertain') {
    const { session, stage } = decision;
    await this.stop(session, false);
    await this.atomic(async () => {
      const op = await this.store.skillOperation(taskId, input.callId);
      if (
        !op ||
        op.status !== 'uncertain' ||
        op.attemptId !== input.attemptId ||
        op.executionId !== input.executionId
      )
        throw new Error('Skill operation is stale');
      const current = await this.store.task(taskId);
      if (
        current.status === 'running' &&
        current.attemptId === input.attemptId &&
        current.executionId === input.executionId
      )
        await this.pause(
          session.botId,
          stage
            ? `Skill execution could not be confirmed during ${stage}. The sandbox was stopped; it was not retried.`
            : 'Skill command outcome was uncertain. The sandbox was stopped; it was not retried.',
        );
      await this.store.saveSkillOperation({ ...op, status: 'interrupted' });
    });
    if (session.skillBusy?.taskId === taskId && session.skillBusy.callId === input.callId)
      session.skillBusy = null;
    return { ignored: true };
  }
  // The transaction (including COMMIT) has succeeded. A rollback must retain the
  // in-memory fence, and a stale completion must never clear a replacement fence.
  const session = decision.release;
  if (session?.skillBusy?.taskId === taskId && session.skillBusy.callId === input.callId)
    session.skillBusy = null;
  return decision.result;
}
