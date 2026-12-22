import { MULTIPLAYER_TOOL_NAMES } from '../../shared/contracts/multiplayer-tools.ts';
import { assertMultiplayerToolInput, conversationArtifacts } from './multiplayer-isolation.ts';
import { WORKSPACE_TOOL_NAMES } from '../../shared/contracts/workspace-tools.ts';
import { workspaceTool } from './workspace-tools.ts';
import { actionCategory, readActionPolicy, reviewAction } from '../approvals/service.ts';
import { randomUUID } from 'node:crypto';
import { webSearch } from '../web/search.ts';
import { ConnectionError } from '../connections/http.ts';
import { sharedTools } from '../../shared/contracts/execution-profile.ts';
import { vaultTool } from '../vault/tools.ts';
import type { TaskRecord } from '../../shared/contracts/entities.ts';
import { FILE_TOOL_NAMES, DRIVE_TOOLS } from '../../shared/contracts/file-tools.ts';
import { saveDriveArtifact } from '../project-drives/artifact.ts';
import { driveForBot, mountedSandbox, driveRequest } from '../project-drives/reader.ts';
import type { ToolRequest } from '../../shared/contracts/model.ts';
import { record } from '../../shared/contracts/validation.ts';
import { fileWorker } from '../files/worker-client.ts';
import { displayText, optionalString, stringValue, toolInput, workerInput } from '../input.ts';
import type { Lab } from '../lab.ts';
import { mediaBlocks } from '../media.ts';
import { NOTE_TOOL_NAMES } from '../notes/service.ts';
import { RECOVERY_PREFIX, recoveryHash } from '../recovery/service.ts';
import { REMINDER_TOOL_NAMES } from '../reminders/service.ts';
import { ROUTINE_TOOL_NAMES } from '../routines/service.ts';
import type { CommandResult } from '../session.ts';
import { Session } from '../session.ts';
import { readSkillFile } from '../skills/catalog.ts';
import { text } from '../store.ts';
import { readWebpage } from '../web/read-page.ts';
import { createBotFromTask } from './bot-creation.ts';
import { getBotSetup, updateBotFromTask } from './bot-customization.ts';
import { normalizeBotTarget } from '../../shared/contracts/bot-customization.ts';
type ToolReceipt = { fingerprint: string; result: unknown };
type Context = Pick<
  Lab,
  | 'credentials'
  | 'closing'
  | 'taskAsyncTool'
  | 'connections'
  | 'atomic'
  | 'authorizeRun'
  | 'session'
  | 'authorizeTask'
  | 'config'
  | 'pause'
  | 'requireTool'
  | 'performTool'
  | 'readCommandOutput'
  | 'store'
  | 'asyncTools'
  | 'files'
  | 'driveRequests'
  | 'deps'
  | 'reminders'
  | 'notes'
  | 'routines'
  | 'desktop'
  | 'stop'
>;
export async function taskTool(this: Context, taskId: string, value: unknown): Promise<unknown> {
  const input = toolInput(value);
  // A normal filename search should find a teammate's work even when the caller
  // does not know which storage the file lives in.
  const searchDrive =
    input.name === 'search_files' &&
    (await this.atomic(async () => {
      const task = await this.authorizeRun(taskId, input);
      const session = task.sessionId ? this.session(task.sessionId) : null;
      return session?.projectDriveId && mountedSandbox(task.botId, session.projectDriveId, session);
    }));
  if (
    searchDrive ||
    DRIVE_TOOLS.some((tool) => tool.name === input.name) ||
    ['web_search', 'read_webpage', 'read_document', 'create_document'].includes(input.name)
  )
    return this.taskAsyncTool(taskId, input);
  const review = actionCategory(input.name)
    ? await this.atomic(async () => {
        const task = await this.authorizeRun(taskId, input);
        await this.requireTool(task, input.name);
        await assertMultiplayerToolInput(this.store, task, input.name, input.args);
        const session = task.sessionId ? this.session(task.sessionId) : null;
        if (session && input.epoch !== task.desktopEpoch)
          throw new Error('Computer control changed');
        if (session) await this.authorizeTask(session, taskId, input.epoch);
        const result = await reviewAction(this.store, task, input);
        await this.deps.assertMembership?.();
        return {
          result,
          version: actionCategory(input.name)
            ? (await readActionPolicy(this.store, task.botId)).version
            : null,
        };
      })
    : { result: null, version: null };
  if (review.result) return review.result;
  const assertReview = async (task: TaskRecord) => {
    if (
      review.version !== null &&
      review.version !== (await readActionPolicy(this.store, task.botId)).version
    )
      throw new Error('Action rules changed before execution. Request a new action.');
  };
  if (['request_secret', 'list_secrets', 'manage_secret'].includes(input.name))
    return vaultTool(this, taskId, input);
  if (input.name === 'update_bot') {
    const change = await this.atomic(async () => {
      const task = await this.authorizeRun(taskId, input);
      await this.requireTool(task, input.name);
      await assertMultiplayerToolInput(this.store, task, input.name, input.args);
      const s = task.sessionId ? this.session(task.sessionId) : null;
      if (s && input.epoch !== task.desktopEpoch) throw new Error('Computer control changed');
      if (s) await this.authorizeTask(s, taskId, input.epoch);
      await assertReview(task);
      const change = await updateBotFromTask(this, task, input.args, input.callId);
      // Self-revocation deliberately ends this execution. Commit the change and
      // its visible confirmation; all subsequent worker calls remain fenced.
      if (!change.interruptedTaskIds.includes(taskId)) {
        await this.authorizeRun(taskId, input);
        if (s) await this.authorizeTask(s, taskId, input.epoch);
      }
      await this.deps.assertMembership?.();
      return change;
    });
    if (change.terminate) await this.stop(change.terminate, false);
    return change.result;
  }
  if (input.name === 'call_connector_tool' || input.name === 'list_connector_tools') {
    if (!this.connections) throw new Error('Connections are unavailable');
    const authorize = () =>
      this.atomic(async () => {
        const task = await this.authorizeRun(taskId, input),
          s = task.sessionId ? this.session(task.sessionId) : null;
        await this.requireTool(task, input.name);
        await assertMultiplayerToolInput(this.store, task, input.name, input.args);
        if (s && input.epoch !== task.desktopEpoch) throw new Error('Computer control changed');
        if (s) await this.authorizeTask(s, taskId, input.epoch);
        await assertReview(task);
        return task;
      });
    const task = await authorize();
    if (input.name === 'list_connector_tools')
      return this.atomic(async () => {
        await authorize();
        const tools = await this.connections!.toolsForBot(task.botId, this.config.tenantScope);
        await authorize();
        return { tools };
      });
    const connectionId = stringValue(input.args.connectionId, 'Connection ID'),
      toolName = stringValue(input.args.toolName, 'Tool name'),
      args = input.args.args ?? {};
    const dispatch = <T>(send: () => Promise<T>) =>
      this.atomic(async () => {
        await authorize();
        return send();
      });
    try {
      return await this.connections.execute({
        taskId,
        callId: input.callId,
        botId: task.botId,
        connectionId,
        toolName,
        args,
        authorize,
        dispatch,
        ...this.config.tenantScope,
      });
    } catch (error) {
      if (record(error).code === 'outcome_unknown')
        await this.atomic(async () => {
          // An old worker must not pause a replacement task after takeover.
          try {
            await authorize();
          } catch {
            return;
          }
          await this.pause(
            task.botId,
            error instanceof ConnectionError
              ? error.message
              : 'A connector action could not be confirmed. Review the service before sending a new task. The action was not retried.',
          );
        });
      // Nothing was sent, so the agent can explain or choose another tool. Task
      // authorization failures are plain errors and still stop the task.
      if (error instanceof ConnectionError && error.code !== 'outcome_unknown')
        return {
          isError: true,
          code: error.code,
          content: [{ type: 'text', text: error.message }],
        };
      throw error;
    }
  }
  return this.atomic(async () => {
    const task = await this.authorizeRun(taskId, input),
      s = task.sessionId ? this.session(task.sessionId) : null;
    await this.requireTool(task, input.name);
    await assertMultiplayerToolInput(this.store, task, input.name, input.args);
    if (s && input.epoch !== task.desktopEpoch) throw new Error('Computer control changed');
    if (s) await this.authorizeTask(s, taskId, input.epoch);
    await assertReview(task);
    const result = await this.performTool(task, s, input);
    await this.authorizeRun(taskId, input);
    if (s) await this.authorizeTask(s, taskId, input.epoch);
    return result;
  });
}
export async function taskAsyncTool(
  this: Context,
  taskId: string,
  value: unknown,
): Promise<unknown> {
  const input = toolInput(value);
  const { name, args, callId } = input;
  text(callId, 'Tool call ID', 150);
  if (callId.startsWith(RECOVERY_PREFIX)) throw new Error('Reserved tool call ID');
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    JSON.stringify(args).length > 300000
  )
    throw new Error('Invalid document or page arguments');
  let fingerprint = recoveryHash({ name, args });
  const receiptId = `async:${callId}`,
    key = `${taskId}:${callId}`;
  const driveTool = name === 'search_files' || DRIVE_TOOLS.some((tool) => tool.name === name);
  let driveTarget: { id: string; sandbox: string } | undefined;
  const authorize = async () => {
    const task = await this.authorizeRun(taskId, input);
    await this.requireTool(task, name);
    await assertMultiplayerToolInput(this.store, task, name, args);
    if (task.sessionId) {
      if (input.epoch !== task.desktopEpoch) throw new Error('Computer control changed');
      await this.authorizeTask(this.session(task.sessionId), taskId, input.epoch);
    }
    if (driveTool) {
      const drive = await driveForBot(this.store, task.botId);
      const session = task.sessionId ? this.session(task.sessionId) : null;
      const sandbox = drive && mountedSandbox(task.botId, drive.id, session);
      if (!drive || !sandbox) throw new Error('Assigned drive is unavailable in this sandbox');
      if (driveTarget && (driveTarget.id !== drive.id || driveTarget.sandbox !== sandbox))
        throw new Error('Drive access changed');
      driveTarget = { id: drive.id, sandbox };
      fingerprint = recoveryHash({ name, args, driveId: drive.id, sandbox });
    }
    return task;
  };
  let reviewVersion: number | undefined;
  const { pending, saved } = await this.atomic(async () => {
    const task = await authorize(),
      previous = await this.store.receipt<ToolReceipt>(taskId, receiptId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error('Tool call input changed');
      return { saved: previous.result };
    }
    const active = this.asyncTools.get(key);
    if (active) {
      if (active.fingerprint !== fingerprint) throw new Error('Tool call input changed');
      return { pending: active.pending };
    }
    const blocked = await reviewAction(this.store, task, input);
    await this.deps.assertMembership?.();
    if (blocked) return { saved: blocked };
    if (actionCategory(name))
      reviewVersion = (await readActionPolicy(this.store, task.botId)).version;
    let pending: Promise<unknown>;
    const processing = {
      scope: { tenantId: this.config.tenantScope?.workspaceId ?? 'local', taskId },
      authorize: () => this.atomic(authorize),
    };
    if (driveTarget) {
      const privateFiles =
        name === 'search_files' ? await this.files.tool(task, name, args) : undefined;
      const mode =
        name === 'publish_drive_file'
          ? 'attachment'
          : name === 'edit_drive_file'
            ? 'edit'
            : name === 'create_drive_file'
              ? 'create'
              : name === 'read_drive_file'
                ? 'read'
                : 'find';
      const driveInput = driveRequest(mode, args);
      if (mode === 'edit' || mode === 'create') {
        // Persist intent before the worker can claim this mutation. A missing completion
        // after restart must never dispatch the same write again.
        const intentId = `drive-intent:${callId}`;
        if (await this.store.receipt(taskId, intentId))
          throw new Error('Drive change already dispatched. Read the file to verify its state.');
        await this.store.saveReceipt(taskId, intentId, { fingerprint });
      }
      const reading = this.driveRequests.run(
        this.deps.dispatch,
        driveTarget.sandbox,
        driveInput,
        () =>
          this.atomic(async () => {
            await authorize();
            if (
              reviewVersion !== undefined &&
              (await readActionPolicy(this.store, task.botId)).version !== reviewVersion
            )
              throw new Error('Action rules changed');
          }),
      );
      pending = privateFiles
        ? reading.then(
            (drive) => ({ ...privateFiles, drive, readDriveFilesWith: 'read_drive_file' }),
            () => ({
              ...privateFiles,
              drive: { error: 'The shared drive search did not complete.' },
            }),
          )
        : reading;
    } else if (name === 'read_document') {
      if ((typeof args.artifactId === 'string') === (typeof args.path === 'string'))
        throw new Error('Provide exactly one artifactId or working-file path');
      if (args.path !== undefined) await this.requireTool(task, 'read_file');
      const bytes =
        args.path !== undefined
          ? (await this.files.get(task.botId, stringValue(args.path, 'File path'))).content
          : (await this.store.artifact(stringValue(args.artifactId, 'Artifact ID'), true)).content;
      if (bytes.length > 4_000_000) throw new Error('Document exceeds 4 MB');
      pending = fileWorker({ kind: 'read', bytes }, processing);
    } else if (name === 'create_document') {
      if (
        typeof args.format !== 'string' ||
        !['docx', 'xlsx', 'pptx'].includes(args.format) ||
        typeof args.name !== 'string' ||
        !args.name.endsWith('.' + args.format) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,99}$/.test(args.name)
      )
        throw new Error('Use a simple document filename matching its format');
      pending = fileWorker(
        {
          kind: 'create',
          format: args.format,
          title: stringValue(args.title, 'Title'),
          paragraphs: args.paragraphs,
          sheets: args.sheets,
          slides: args.slides,
        },
        processing,
      );
    } else if (name === 'web_search') {
      if (!sharedTools(task))
        throw new Error('Search uses the native provider for this legacy task');
      pending = webSearch(args, this.deps.webSearch);
    } else if (name === 'read_webpage') {
      pending = readWebpage(
        { url: stringValue(args.url, 'Page URL') },
        this.deps.webRead,
        processing,
      );
    } else throw new Error('Unknown document or page tool');
    pending.catch(() => {});
    this.asyncTools.set(key, { fingerprint, pending });
    return { pending };
  });
  if (saved !== undefined) return saved;
  try {
    const value = await pending;
    return await this.atomic(async () => {
      const task = await authorize(),
        previous = await this.store.receipt<ToolReceipt>(taskId, receiptId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new Error('Tool call input changed');
        return previous.result;
      }
      if (
        reviewVersion !== undefined &&
        reviewVersion !== (await readActionPolicy(this.store, task.botId)).version
      )
        throw new Error('Action rules changed before the result was saved.');
      let result = value;
      if (name === 'publish_drive_file') {
        const artifact = await saveDriveArtifact(this.store, stringValue(args.path), value, {
          taskId,
          botId: task.botId,
          replacesArtifactId: optionalString(args.replacesArtifactId),
        });
        await this.store.chat(task.botId, 'artifact', `Saved ${artifact.name}`, {
          taskId,
          artifactIds: [artifact.id],
        });
        result = artifact;
      }
      if (name === 'create_document') {
        const types: Record<string, string> = {
          docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        };
        const document = await this.store.saveArtifact({
          replacesArtifactId: optionalString(args.replacesArtifactId),
          name: stringValue(args.name),
          mime: types[stringValue(args.format)],
          content: Buffer.from(stringValue(record(value).base64), 'base64'),
          botId: task.botId,
          taskId,
        });
        const preview = await this.store.saveArtifact({
          name: args.name + '.preview.md',
          mime: 'text/markdown',
          content: stringValue(record(value).preview),
          botId: task.botId,
          taskId,
        });
        await this.store.query(
          "UPDATE artifacts SET json=jsonb_set(json,'{previewArtifactId}',to_jsonb($2::text)) WHERE id=$1",
          [document.id, preview.id],
        );
        result = {
          document: { ...document, previewArtifactId: preview.id },
          preview,
          notice: 'Preview shows document content, not a rendered page or slide layout.',
        };
        await this.store.chat(task.botId, 'artifact', `Created ${stringValue(args.name)}`, {
          taskId,
          artifactIds: [document.id, preview.id],
        });
      }
      await this.store.saveReceipt(taskId, receiptId, { fingerprint, result });
      return result;
    });
  } finally {
    if (this.asyncTools.get(key)?.pending === pending) this.asyncTools.delete(key);
  }
}
export async function taskAction(
  this: Context,
  taskId: string,
  value: unknown,
): Promise<CommandResult> {
  const input = workerInput(value);
  const { pending } = await this.atomic(async () => {
    const task = await this.authorizeRun(taskId, input);
    await this.requireTool(task, 'computer');
    if (!task.sessionId || !task.computerRequest)
      throw new Error('Start the computer before using computer actions');
    const s = this.session(task.sessionId);
    await this.authorizeTask(s, taskId, input.epoch);
    if (input.epoch !== task.desktopEpoch) throw new Error('Computer control changed');
    const action = record(input.action);
    const blocked = ['screenshot', 'cursor_position'].includes(String(action.action))
      ? null
      : await reviewAction(this.store, task, {
          name: 'computer',
          args: action,
          callId: typeof input.callId === 'string' ? input.callId : randomUUID(),
          epoch: input.epoch,
        });
    if (blocked) return { pending: Promise.resolve({ error: blocked.error }) };
    const pending = s.command(input.action, 'agent', input.epoch);
    pending.catch(() => {});
    return { pending };
  });
  const result = await pending;
  await this.deps.assertMembership?.();
  return result;
}
export async function performTool(
  this: Context,
  task: TaskRecord,
  s: Session | null,
  input: Omit<ToolRequest, 'args'> & { args?: Record<string, unknown> },
): Promise<unknown> {
  const { callId, name, args = {} } = input,
    taskId = task.id;
  await this.requireTool(task, name);
  await assertMultiplayerToolInput(this.store, task, name, args);
  text(callId, 'Tool call ID', 150);
  if (callId.startsWith(RECOVERY_PREFIX)) throw new Error('Reserved tool call ID');
  if (MULTIPLAYER_TOOL_NAMES.includes(name)) {
    if (!this.deps.multiplayerTools) throw new Error('Company bot collaboration is unavailable');
    const receiptId = `multiplayer:${callId}`;
    const fingerprint = recoveryHash({ name, args });
    const previous = await this.store.receipt<ToolReceipt>(taskId, receiptId);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new Error('Collaboration request input changed');
      return previous.result;
    }
    if (name === 'request_bot_help') {
      const artifactIds = await this.store.validateArtifactIds(args.artifactIds ?? []);
      for (const id of artifactIds)
        await assertMultiplayerToolInput(this.store, task, 'read_artifact', { id });
    }
    const result = await this.deps.multiplayerTools.execute({
      taskId,
      botId: task.botId,
      name,
      args,
      callId,
    });
    await this.store.saveReceipt(taskId, receiptId, { fingerprint, result });
    return result;
  }
  if (WORKSPACE_TOOL_NAMES.includes(name)) return workspaceTool(this, task, name, args, callId);
  if (name === 'read_command_output') return this.readCommandOutput(task, args);
  if (name === 'create_bot') return createBotFromTask(this.store, task, args, callId);
  if (name === 'get_bot') return getBotSetup(this.store, task, args);
  if (REMINDER_TOOL_NAMES.includes(name)) {
    if (name === 'list_reminders') return this.reminders.list(task.botId);
    return this.reminders.operate(task.botId, name.replace('_reminder', ''), args, {
      requestId: `tool:${taskId}:${callId}`,
      sourceTaskId: taskId,
    });
  }
  if (NOTE_TOOL_NAMES.includes(name)) {
    if (name === 'list_notes') return this.notes.list(task.botId);
    return this.notes.operate(
      task.botId,
      name === 'save_note' ? 'create' : name.replace('_note', ''),
      args,
      { requestId: `tool:${taskId}:${callId}`, sourceTaskId: taskId },
    );
  }
  if (ROUTINE_TOOL_NAMES.includes(name)) {
    if (name === 'list_routines') return this.routines.list(task.botId);
    return this.routines.operate(task.botId, name.replace('_routine', ''), args, {
      requestId: `tool:${taskId}:${callId}`,
      sourceTaskId: taskId,
    });
  }
  if (FILE_TOOL_NAMES.includes(name)) {
    const receiptId = `files:${callId}`,
      fingerprint = recoveryHash({ name, args });
    const previous = await this.store.receipt<ToolReceipt>(taskId, receiptId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error('File call input changed');
      return previous.result;
    }
    if (s?.skillBusy)
      throw new Error('Wait for the active sandbox command before changing working files');
    const privateResult = await this.files.tool(task, name, args);
    const result =
      s?.projectDriveId &&
      !s.stopped &&
      s.workspaceReady &&
      (name === 'list_files' || name === 'search_files')
        ? {
            ...privateResult,
            drive: 'For shared drive files, use find_drive_files, then read_drive_file.',
          }
        : privateResult;
    if (name === 'publish_file' && 'id' in result && 'name' in result)
      await this.store.chat(task.botId, 'artifact', `Published ${result.name}`, {
        taskId,
        artifactIds: [result.id],
      });
    await this.store.saveReceipt(taskId, receiptId, { fingerprint, result });
    return result;
  }
  const previous = await this.store.receipt(taskId, callId);
  if (previous) return previous;
  let result;
  if (name === 'list_skills')
    result = { skills: await this.store.skills(normalizeBotTarget(args.botId) ?? task.botId) };
  else if (name === 'read_skill') {
    const skill = (
      await this.store.skills(normalizeBotTarget(args.botId) ?? task.botId, true)
    ).find((s) => s.name === args.name);
    if (!skill) throw new Error('Skill not installed for this bot');
    result = readSkillFile(skill, optionalString(args.path));
  } else if (name === 'list_artifacts')
    result = { artifacts: await conversationArtifacts(this.store, task.botId) };
  else if (name === 'read_artifact') {
    const a = await this.store.artifact(stringValue(args.id, 'Artifact ID'), true),
      { content, ...meta } = a;
    result = {
      ...meta,
      modelContent: await mediaBlocks(a),
      ...(a.mime.startsWith('text/') || a.mime === 'application/json'
        ? { content: content.toString('utf8').slice(0, 60000), truncated: content.length > 60000 }
        : { message: 'Binary artifact. Use the shared shelf to download or preview it.' }),
    };
  } else if (name === 'save_artifact' || name === 'capture_screenshot') {
    if (
      name === 'capture_screenshot' &&
      (!task.computerRequest || !s?.frame || Date.now() - s.frameAt > 10000)
    )
      throw new Error('No recent desktop frame available');
    result = await this.store.saveArtifact({
      replacesArtifactId:
        name === 'save_artifact' ? optionalString(args.replacesArtifactId) : undefined,
      name: stringValue(
        args.name || (name === 'capture_screenshot' ? 'screenshot.jpg' : undefined),
        'Filename',
      ),
      content:
        name === 'capture_screenshot' ? s!.frame! : text(args.content, 'Artifact content', 300000),
      mime:
        name === 'capture_screenshot' ? 'image/jpeg' : stringValue(args.mime || 'text/markdown'),
      description: args.description === undefined ? '' : displayText(args.description),
      botId: task.botId,
      taskId,
    });
    await this.store.chat(task.botId, 'artifact', `Saved ${result.name}`, {
      taskId,
      artifactIds: [result.id],
    });
  } else if (name === 'handoff') {
    const artifactIds = await this.store.validateArtifactIds(args.artifactIds || []);
    for (const id of artifactIds)
      await assertMultiplayerToolInput(this.store, task, 'read_artifact', { id });
    const child = await this.store.createTask(
      stringValue(args.botId, 'Bot ID'),
      stringValue(args.prompt, 'Prompt'),
      {
        parentId: task.id,
        artifactIds,
      },
    );
    result = {
      taskId: child.id,
      botId: args.botId,
      status: 'queued',
      message:
        'Handoff queued asynchronously. Its result will appear in your chat. Do not wait or poll.',
    };
  } else throw new Error('Unknown team tool');
  await this.store.saveReceipt(taskId, callId, result);
  return result;
}
