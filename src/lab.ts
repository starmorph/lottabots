import { wakeWorkspace } from './tenancy/activity.ts';
import {
  assertMultiplayerTool,
  authorizeMultiplayerExecution,
} from './runtime/multiplayer-isolation.ts';
import { deploymentModel } from './providers/configuration.ts';
import { normalizeModelSelection } from '../shared/contracts/model-settings.ts';
import { BotCredentials } from './credentials/service.ts';
import { CredentialClient } from './credentials/client.ts';
import type { TaskRecord } from '../shared/contracts/entities.ts';
import type { ToolRequest } from '../shared/contracts/model.ts';
import { assertToolAllowed } from '../shared/contracts/tool-capability.ts';
import type { ConnectionService } from './connections/service.ts';
import { FileService } from './files/service.ts';
import { NoteService } from './notes/service.ts';
import { RecoveryService } from './recovery/service.ts';
import { ReminderService } from './reminders/service.ts';
import { RoutineService } from './routines/service.ts';
import type { RuntimeConfig, RuntimeDeps } from './runtime-types.ts';
import * as botManagement from './runtime/bots.ts';
import * as desktops from './runtime/desktops.ts';
import { DriveRequests } from './project-drives/requests.ts';
import * as skills from './runtime/skills.ts';
import { skillStartReference } from './runtime/skill-intents.ts';
import * as skillResults from './runtime/skill-results.ts';
import * as commandOutput from './runtime/command-output.ts';
import * as taskContext from './runtime/task-context.ts';
import { prewarmBot } from './runtime/prewarm.ts';
import { claimAgentBootstrap } from './runtime/agent-bootstrap.ts';
import * as recoveryPayloads from './runtime/recovery-payloads.ts';
import { TaskRuntime } from './runtime/tasks.ts';
import { TaskRecovery } from './runtime/task-recovery.ts';
import { TaskWorkspaces } from './runtime/task-workspaces.ts';
import { RuntimeGuard } from './runtime/guard.ts';
import { tick } from './runtime/maintenance.ts';
import * as tools from './runtime/tools.ts';
import { Session } from './session.ts';
import type { Store } from './store.ts';
import { workspaceState } from './workspace/state.ts';
type WorkspaceRequest = {
  taskId: string;
  attemptId?: string;
  executionId?: string;
  capability?: string;
  purpose?: 'agent';
  reason?: unknown;
};

const liveTask = (t: TaskRecord) => ['dispatching', 'running'].includes(t.status);
export class Lab {
  readonly driveRequests = new DriveRequests();
  resultScanAfter?: string;
  declare store: Store;
  declare config: RuntimeConfig;
  declare deps: RuntimeDeps;
  declare files: FileService;
  declare credentials: BotCredentials;
  declare recovery: RecoveryService;
  declare reminders: ReminderService;
  declare notes: NoteService;
  declare routines: RoutineService;
  declare connections?: ConnectionService;
  declare sessions: Map<string, Session>;
  declare latest: Map<string, string>;
  declare deleting: Map<string, Promise<{ ok: boolean }>>;
  private readonly tasks: TaskRuntime;
  private readonly taskRecoveryRuntime: TaskRecovery;
  declare starting: Map<string, Promise<Session>>;
  declare stopping: Map<string, Promise<void>>;
  declare pendingEvents: { s: Session; kind: string; content: unknown }[];
  declare closing: boolean;
  declare asyncTools: Map<string, { fingerprint: string; pending: Promise<unknown> }>;

  static async open(store: Store, config: RuntimeConfig, deps: RuntimeDeps) {
    const lab = new Lab(store, config, deps);
    await lab.atomic(async () => {
      await store.migrateToolPolicies();
      await store.migrateTaskModels();
      await store.recover();
      for (const saved of await store.desktops()) {
        const s = lab.wrap(Object.assign(new Session(1), saved));
        s.stopped = true;
        s.status = saved.status === 'stopped' ? 'stopped' : 'interrupted';
        lab.sessions.set(s.id, s);
        lab.latest.set(s.botId, s.id);
        await store.saveDesktop(s);
      }
    });
    return lab;
  }
  constructor(store: Store, config: RuntimeConfig, deps: RuntimeDeps) {
    this.store = store;
    if (config.modelProvider || config.model)
      store.defaultModel = normalizeModelSelection({
        provider: config.modelProvider ?? store.defaultModel.provider,
        model:
          config.model ??
          (config.modelProvider && config.modelProvider !== store.defaultModel.provider
            ? deploymentModel({ MODEL_PROVIDER: config.modelProvider }).model
            : store.defaultModel.model),
      });
    this.config = config;
    this.deps = deps;
    this.files = new FileService(store);
    this.credentials = new BotCredentials(store, {
      client: deps.credentialClient ?? (() => new CredentialClient()),
      authorize: async () => {
        await deps.assertMembership?.();
        if (this.closing) throw new Error('App is stopping');
      },
      assertStopped: (botId) => {
        if (
          [...this.sessions.values()].some(
            (s) =>
              s.botId === botId &&
              (s.status !== 'stopped' ||
                (!s.sandboxId && !s.cleanupConfirmed && s.workspaceClaimed !== false)),
          )
        )
          throw new Error(
            'Stop this bot’s sandbox and confirm cleanup before changing credentials.',
          );
      },
    });
    this.asyncTools = new Map();
    this.recovery = new RecoveryService(store);
    this.reminders = new ReminderService(store, {
      now: deps.reminderNow || Date.now,
      authorization: config.tenantScope,
    });
    this.notes = new NoteService(store, { authorization: config.tenantScope });
    this.routines = new RoutineService(store, {
      now: deps.routineNow || Date.now,
      submit: (...args: Parameters<Lab['submit']>) => this.submit(...args),
      automatic:
        config.routinesEnabled === true &&
        config.executionEnabled !== false &&
        !!config.agentConfigured,
      budgetPolicy: deps.routineBudgetPolicy,
      budgetQuote: deps.routineBudgetQuote,
      context: async (botId: string) => {
        await deps.assertMembership?.();
        const connectors = this.connections
          ? await this.connections.toolsForBot(botId, config.tenantScope)
          : [];
        const selection =
          (await store.bot(botId)).modelSelection ?? (await store.modelSettings()).effective;
        return {
          authorization: config.tenantScope,
          capabilitiesAvailable: connectors.every((tool) => tool.available),
          configuration: {
            provider: selection.provider,
            model: selection.model,
            connectors: connectors
              .map(({ available: _available, ...tool }) => tool)
              .sort((a, b) =>
                `${a.connectionId}:${a.name}`.localeCompare(`${b.connectionId}:${b.name}`),
              ),
          },
        };
      },
    });
    this.deleting = new Map();
    this.sessions = new Map();
    this.latest = new Map();
    this.starting = new Map();
    this.stopping = new Map();
    this.pendingEvents = [];
    this.closing = false;
    const guard = new RuntimeGuard({
      atomic: (fn) => this.atomic(fn),
      assertExecution: () => {
        this.assertExecution();
        if (this.closing) throw new Error('App is stopping');
      },
      assertMembership: async () => this.deps.assertMembership?.(),
    });
    const workspaces = new TaskWorkspaces({
      desktop: (botId) => this.desktop(botId),
      session: (id) => this.session(id),
      authorize: (session, taskId, epoch) => this.authorizeTask(session, taskId, epoch),
      store,
    });
    this.tasks = new TaskRuntime({
      store,
      config,
      guard,
      workspaces,
      isClosing: () => this.closing,
      dispatch: (...args) => this.deps.dispatch(...args),
      assertMembership: async () => this.deps.assertMembership?.(),
      authorizeRoutine: (task) => this.routines.authorizeTask(task),
      authorizeMultiplayer: (bot, task) => authorizeMultiplayerExecution(this.deps, bot, task),
      resultFailure: (task, input) => skillResults.resultFailureMessage.call(this, task, input),
    });
    this.taskRecoveryRuntime = new TaskRecovery({
      store,
      config,
      guard,
      workspaces,
      recovery: this.recovery,
      authorizeMultiplayer: (bot, task) => authorizeMultiplayerExecution(this.deps, bot, task),
      authorizeRun: (taskId, value) => this.tasks.authorizeRun(taskId, value),
    });
  }
  assertExecution() {
    if (this.config.executionEnabled === false)
      throw Object.assign(new Error('Bot execution is disabled until provider setup is complete'), {
        code: 'execution_disabled',
      });
  }
  async atomic<T>(fn: () => Promise<T>): Promise<T> {
    return this.store.transaction(async () => {
      const result = await fn();
      await this.flushEvents();
      return result;
    });
  }
  async flushEvents() {
    // Session emits synchronously (including command timeouts). Drain in a short
    // transaction, never launch unawaited DB writes from an event callback.
    while (this.pendingEvents.length) {
      const { s, kind, content } = this.pendingEvents[0];
      await this.store.saveDesktop(s);
      await this.store.event(s.botId, kind, content);
      this.pendingEvents.shift();
    }
  }
  wrap(s: Session) {
    s.agentConfigured = this.config.agentConfigured;
    const original = s.event.bind(s);
    s.event = (kind: string, content) => {
      original(kind, content);
      this.pendingEvents.push({ s, kind, content });
      wakeWorkspace(this.store);
    };
    return s;
  }
  session(id: string) {
    const s = this.sessions.get(id);
    if (!s) throw new Error('Desktop not found');
    return s;
  }
  desktop(botId: string) {
    return this.sessions.get(this.latest.get(botId) ?? '');
  }
  async requireTool(task: TaskRecord, name: string) {
    const bot = await this.store.bot(task.botId);
    assertMultiplayerTool(bot, name);
    assertToolAllowed(task, bot, name);
  }
  async updateBotProfile(
    botId: string,
    input: unknown,
  ): ReturnType<typeof botManagement.updateBotProfile> {
    return botManagement.updateBotProfile.call(this, botId, input);
  }
  async deleteBot(botId: string): ReturnType<typeof botManagement.deleteBot> {
    return botManagement.deleteBot.call(this, botId);
  }
  async deleteBotOnce(botId: string): ReturnType<typeof botManagement.deleteBotOnce> {
    return botManagement.deleteBotOnce.call(this, botId);
  }
  state() {
    return workspaceState(this);
  }
  async reconcile(): ReturnType<typeof desktops.reconcile> {
    return desktops.reconcile.call(this);
  }
  async start(
    botId: string,
    request?: WorkspaceRequest,
    computer = true,
  ): ReturnType<typeof desktops.start> {
    return desktops.start.call(this, botId, request, computer);
  }
  async startOnce(
    botId: string,
    request: WorkspaceRequest | undefined,
    computer: boolean,
  ): ReturnType<typeof desktops.startOnce> {
    return desktops.startOnce.call(this, botId, request, computer);
  }
  async submit(
    botId: string,
    prompt: string,
    options: Parameters<Store['createTask']>[2] = {},
  ): ReturnType<TaskRuntime['submit']> {
    return this.tasks.submit(botId, prompt, options);
  }
  async drainTasks(botId?: string) {
    await this.tasks.drain(botId);
  }
  async pump(botId: string): ReturnType<TaskRuntime['pump']> {
    return this.tasks.pump(botId);
  }
  async claimRun(taskId: string, value: unknown): ReturnType<typeof claimAgentBootstrap> {
    return claimAgentBootstrap(
      {
        claimRun: (id, input) => this.tasks.claimRun(id, input),
        requestWorkspace: (id, input, computer, agent) =>
          this.requestWorkspace(id, input, computer, agent),
        taskContext: (id, input) => this.taskContext(id, input),
      },
      taskId,
      value,
    );
  }
  async authorizeRun(taskId: string, value: unknown): ReturnType<TaskRuntime['authorizeRun']> {
    return this.tasks.authorizeRun(taskId, value);
  }
  async reconcileRecoveryPayloads(): ReturnType<typeof recoveryPayloads.reconcileRecoveryPayloads> {
    return recoveryPayloads.reconcileRecoveryPayloads.call(this);
  }
  async taskRecoveryPayload(
    taskId: string,
    value: unknown,
  ): ReturnType<typeof recoveryPayloads.taskRecoveryPayload> {
    return recoveryPayloads.taskRecoveryPayload.call(this, taskId, value);
  }
  async taskRecovery(
    taskId: string,
    value: unknown,
    options?: { deliveryVersion: 2 },
  ): ReturnType<TaskRecovery['taskRecovery']> {
    return this.taskRecoveryRuntime.taskRecovery(taskId, value, options);
  }
  async resumeTask(
    taskId: string,
    input: { revision?: unknown } = {},
  ): ReturnType<TaskRecovery['resumeTask']> {
    return this.taskRecoveryRuntime.resumeTask(taskId, input);
  }
  async checkTaskResume(
    task: TaskRecord,
    revision: unknown,
  ): ReturnType<TaskRecovery['checkTaskResume']> {
    return this.taskRecoveryRuntime.checkTaskResume(task, revision);
  }
  async workspaceFiles(s: Session): ReturnType<typeof skills.workspaceFiles> {
    return skills.workspaceFiles.call(this, s);
  }
  async taskContext(taskId: string, value: unknown): ReturnType<typeof taskContext.taskContext> {
    return taskContext.taskContext.call(this, taskId, value);
  }
  async attachComputer(task: TaskRecord, s: Session): ReturnType<typeof desktops.attachComputer> {
    return desktops.attachComputer.call(this, task, s);
  }
  async enableComputer(
    s: Session,
    request?: WorkspaceRequest,
  ): ReturnType<typeof desktops.enableComputer> {
    return desktops.enableComputer.call(this, s, request);
  }
  async prewarmBot(
    botId: string,
    reason: 'automatic' | 'drive' = 'automatic',
  ): ReturnType<typeof prewarmBot> {
    return prewarmBot.call(this, botId, reason);
  }
  async requestComputer(
    taskId: string,
    value: unknown,
  ): ReturnType<typeof desktops.requestComputer> {
    return desktops.requestComputer.call(this, taskId, value);
  }
  async requestWorkspace(
    taskId: string,
    value: unknown,
    computer = false,
    agent = false,
  ): ReturnType<typeof desktops.requestWorkspace> {
    return desktops.requestWorkspace.call(this, taskId, value, computer, agent);
  }
  async skillStart(taskId: string, value: unknown): ReturnType<typeof skills.skillStart> {
    return skills.skillStart.call(this, taskId, value);
  }
  async skillStartReference(
    taskId: string,
    value: unknown,
  ): ReturnType<typeof skillStartReference> {
    return skillStartReference.call(this, taskId, value);
  }
  async skillInput(taskId: string, value: unknown): ReturnType<typeof skills.skillInput> {
    return skills.skillInput.call(this, taskId, value);
  }
  async skillFinish(taskId: string, value: unknown): ReturnType<typeof skills.skillFinish> {
    return skills.skillFinish.call(this, taskId, value);
  }
  async skillResult(taskId: string, value: unknown): ReturnType<typeof skillResults.skillResult> {
    return skillResults.skillResult.call(this, taskId, value);
  }
  async readCommandOutput(
    task: TaskRecord,
    value: unknown,
  ): ReturnType<typeof commandOutput.readCommandOutput> {
    return commandOutput.readCommandOutput.call(this, task, value);
  }
  async savedSkillResult(
    taskId: string,
    resultId: string,
  ): ReturnType<typeof skillResults.savedSkillResult> {
    return skillResults.savedSkillResult.call(this, taskId, resultId);
  }
  async reconcileSkillResults(): ReturnType<typeof skillResults.reconcileSkillResults> {
    return skillResults.reconcileSkillResults.call(this);
  }
  async codingAuthorize(taskId: string, value: unknown) {
    return this.atomic(() => skills.codingAuthorize.call(this, taskId, value));
  }
  async taskEvent(taskId: string, value: unknown): ReturnType<typeof taskContext.taskEvent> {
    return taskContext.taskEvent.call(this, taskId, value);
  }
  async taskTool(taskId: string, value: unknown): ReturnType<typeof tools.taskTool> {
    return tools.taskTool.call(this, taskId, value);
  }
  async taskAsyncTool(taskId: string, value: unknown): ReturnType<typeof tools.taskAsyncTool> {
    return tools.taskAsyncTool.call(this, taskId, value);
  }
  async taskAction(taskId: string, value: unknown): ReturnType<typeof tools.taskAction> {
    return tools.taskAction.call(this, taskId, value);
  }
  async finishRun(taskId: string, value: unknown): ReturnType<TaskRuntime['finishRun']> {
    return this.tasks.finishRun(taskId, value);
  }
  ready(s: Session, frame: Buffer): ReturnType<typeof desktops.ready> {
    return desktops.ready.call(this, s, frame);
  }
  async pause(
    botId: string,
    message = 'Paused for your control. Send a new task to continue this work.',
  ): ReturnType<TaskRuntime['pause']> {
    return this.tasks.pause(botId, message);
  }
  async resume(botId: string): ReturnType<TaskRuntime['resume']> {
    return this.tasks.resume(botId);
  }
  async sendNow(taskId: string): ReturnType<TaskRuntime['sendNow']> {
    return this.tasks.sendNow(taskId);
  }
  async stop(
    s: Session,
    pause = true,
    interruptedTaskId?: string,
  ): ReturnType<typeof desktops.stop> {
    return desktops.stop.call(this, s, pause, interruptedTaskId);
  }
  async stopOnce(
    s: Session,
    pause: boolean,
    interruptedTaskId?: string,
  ): ReturnType<typeof desktops.stopOnce> {
    return desktops.stopOnce.call(this, s, pause, interruptedTaskId);
  }
  async claim(
    s: Session,
    input: { kind: unknown; executionId: unknown; projectDriveVersion?: unknown },
  ): ReturnType<typeof desktops.claim> {
    return this.atomic(() => desktops.claim.call(this, s, input));
  }
  async authorizeTask(
    s: Session,
    taskId: string,
    epoch?: number | null,
  ): ReturnType<typeof desktops.authorizeTask> {
    return desktops.authorizeTask.call(this, s, taskId, epoch);
  }
  async context(s: Session): ReturnType<typeof desktops.context> {
    return desktops.context.call(this, s);
  }
  async authorizeWorkspaceStart(s: Session): ReturnType<typeof desktops.authorizeWorkspaceStart> {
    return desktops.authorizeWorkspaceStart.call(this, s);
  }
  async performTool(
    task: TaskRecord,
    s: Session | null,
    input: Omit<ToolRequest, 'args'> & { args?: Record<string, unknown> },
  ): ReturnType<typeof tools.performTool> {
    return tools.performTool.call(this, task, s, input);
  }
  async tick(): ReturnType<typeof tick> {
    return tick.call(this);
  }
  async close() {
    this.driveRequests.close();
    this.closing = true;
    await Promise.allSettled([this.tasks.drain(), ...this.starting.values()]);
    await Promise.allSettled(
      [...this.sessions.values()]
        .filter((s) => s.status !== 'stopped')
        .map(async (s) => {
          const bot = await this.store.bot(s.botId, { includeDeleting: true });
          // Retiring an idle sandbox must not disable future scheduled/event work.
          // Running work is still interrupted; an existing pause is never cleared.
          const interrupt = !bot.deletingAt && (await this.store.tasks(s.botId)).some(liveTask);
          return this.stop(s, interrupt);
        }),
    );
    await this.atomic(async () => {
      for (const task of await this.store.tasks())
        if (liveTask(task))
          await this.pause(
            task.botId,
            'The app stopped during this task. Send a new message to continue.',
          );
      await this.flushEvents();
    });
  }
}
// These operations contain only in-memory transitions and database queries.
// Serializing them preserves fencing and receipt semantics across await points.
function serialized<Args extends unknown[], Result>(
  name: string,
  operation: (this: Lab, ...args: Args) => Promise<Result>,
) {
  return function (this: Lab, ...args: Args): Promise<Result> {
    return this.atomic(async () => {
      if (!['state', 'pause'].includes(name)) this.assertExecution();
      if (name !== 'pause') await this.deps.assertMembership?.();
      const result = await operation.apply(this, args);
      if (name !== 'pause') await this.deps.assertMembership?.();
      return result;
    });
  };
}
/* oxlint-disable typescript/unbound-method -- The wrapper invokes each original method with its dynamic Lab receiver. */
Lab.prototype.state = serialized('state', Lab.prototype.state);
Lab.prototype.taskRecoveryPayload = serialized(
  'taskRecoveryPayload',
  Lab.prototype.taskRecoveryPayload,
);
Lab.prototype.claim = serialized('claim', Lab.prototype.claim);
Lab.prototype.authorizeTask = serialized('authorizeTask', Lab.prototype.authorizeTask);
Lab.prototype.context = serialized('context', Lab.prototype.context);
Lab.prototype.taskContext = serialized('taskContext', Lab.prototype.taskContext);
Lab.prototype.taskEvent = serialized('taskEvent', Lab.prototype.taskEvent);
Lab.prototype.skillStart = serialized('skillStart', Lab.prototype.skillStart);
Lab.prototype.skillStartReference = serialized(
  'skillStartReference',
  Lab.prototype.skillStartReference,
);
Lab.prototype.skillInput = serialized('skillInput', Lab.prototype.skillInput);
Lab.prototype.enableComputer = serialized('enableComputer', Lab.prototype.enableComputer);

/* oxlint-enable typescript/unbound-method */
