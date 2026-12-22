import { readActionPolicy } from '../approvals/service.ts';
import { qualifiedSelection } from '../providers/catalog.ts';
import type { Store } from '../store.ts';
import { text } from '../store.ts';
import type { TaskRecord, Authorization } from '../../shared/contracts/entities.ts';
import type { Routine, Occurrence } from '../../shared/contracts/routine.ts';
import type { BudgetPolicy, CostQuote, BudgetReservation } from '../budgets/policy.ts';
import { record } from '../../shared/contracts/validation.ts';
export type RoutineContext = {
  authorization?: Authorization;
  capabilitiesAvailable?: boolean;
  configuration?: Record<string, unknown>;
};
export type RoutineOccurrence = Occurrence & {
  id: string;
  routineId: string;
  scheduleVersion: number;
  kind: string;
  createdAt: number;
  status?: string;
  reason?: string;
  blockingTaskId?: string;
  taskId?: string;
  finishedAt?: number;
  budgetReservation?: BudgetReservation;
};
export type RoutineOptions = {
  now?: () => number;
  context?: (botId: string) => Promise<RoutineContext>;
  submit?: Store['createTask'];
  automatic?: boolean;
  budgetPolicy?: BudgetPolicy;
  budgetQuote?: (input: {
    routine: Routine;
    now: number;
    store: Store;
  }) => Promise<CostQuote | null>;
};
type RoutineResult = {
  routine: ReturnType<typeof publicRoutine>;
  automaticRunsEnabled?: boolean;
  occurrence?: RoutineOccurrence;
};
import { randomUUID, createHash } from 'node:crypto';
import { normalizeRoutine, publicRoutine } from '../../shared/contracts/routine.ts';
import { nextOccurrences, occurrenceKey } from './schedule.ts';
import { dueWindow } from './due.ts';
import {
  DEFAULT_UNATTENDED_POLICY,
  normalizeUnattendedPolicy,
  budgetDay,
  unattendedBudgetDecision,
} from '../budgets/policy.ts';

const activeTask = (t: TaskRecord) =>
  ['queued', 'dispatching', 'running', 'waiting', 'unknown', 'interrupted'].includes(t.status);
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
        )
      : value;
const hash = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
const requestKey = (value: unknown) => {
  if (typeof value !== 'string' || !value || value.length > 200)
    throw new Error('A stable routine request ID is required');
  return value;
};
const sameAuthorization = (a: Authorization | undefined, b: Authorization | undefined) =>
  (['userId', 'workspaceId', 'authorizationVersion'] as const).every(
    (key) => a?.[key] === b?.[key],
  );
export const ROUTINE_TOOL_NAMES = [
  'create_routine',
  'list_routines',
  'update_routine',
  'pause_routine',
  'resume_routine',
  'delete_routine',
];

/** All persistence and enqueue operations share the Store's serialized transaction.
 * No external effect or Workflow dispatch runs inside it. Spend enforcement is
 * optional. When explicitly configured, a trusted quote and reservation are
 * still required; unavailable enforcement never silently bypasses that policy. */
export class RoutineService {
  declare store: Store;
  declare now: () => number;
  declare context?: RoutineOptions['context'];
  declare submit?: RoutineOptions['submit'];
  declare automatic: boolean;
  declare budgetPolicy: BudgetPolicy;
  declare budgetQuote?: RoutineOptions['budgetQuote'];

  constructor(
    store: Store,
    {
      now = Date.now,
      context,
      submit,
      automatic = false,
      budgetPolicy = DEFAULT_UNATTENDED_POLICY,
      budgetQuote,
    }: RoutineOptions = {},
  ) {
    this.store = store;
    this.now = now;
    this.context = context;
    this.submit = submit;
    this.automatic = automatic;
    this.budgetPolicy = normalizeUnattendedPolicy(budgetPolicy);
    this.budgetQuote = budgetQuote;
  }
  get automaticRunsEnabled() {
    return (
      this.automatic === true &&
      (!this.budgetPolicy.enforced || typeof this.budgetQuote === 'function')
    );
  }
  async access(botId: string) {
    const bot = await this.store.bot(botId),
      context = (await this.context?.(botId)) || {};
    if (this.store.tenantScoped) {
      if (!context.authorization || context.authorization.workspaceId !== this.store.workspaceId)
        throw new Error('Routine authorization must match its workspace');
      await this.store.assertMembership(context.authorization);
    }
    return { ...context, bot };
  }
  async trusted(botId: string, modelConfiguration?: TaskRecord['modelConfiguration']) {
    const { bot, ...context } = await this.access(botId);
    const selection = bot.modelSelection ?? (await this.store.modelSettings()).effective;
    const profile = modelConfiguration
      ? modelConfiguration.executionProfile
      : qualifiedSelection(selection, this.store.modelCatalog).executionProfile;
    const intensity = modelConfiguration ? modelConfiguration.intensity : selection.intensity;
    const actionPolicyVersion = (await readActionPolicy(this.store, botId)).version;
    const configuration = {
      ...(actionPolicyVersion ? { actionPolicyVersion } : {}),
      ...(intensity === undefined ? {} : { intensity }),
      ...(profile ? { executionProfile: profile } : {}),
      instructions: bot.instructions || '',
      enabledTools: bot.enabledTools ?? null,
      provider: selection.provider,
      model: selection.model,
      ...context.configuration,
      ...(modelConfiguration
        ? { provider: modelConfiguration.provider, model: modelConfiguration.model }
        : {}),
    };
    return { ...context, bot, configuration, configVersion: hash(configuration) };
  }
  async get(botId: string, id: string, { deleted = false } = {}) {
    if (typeof id !== 'string') throw new Error('Routine ID required');
    const [row] = await this.store.query<{
      json: import('../../shared/contracts/routine.ts').Routine;
    }>('SELECT json FROM routines WHERE id=$1 AND bot_id=$2', [id, botId]);
    if (!row || (row.json.deletedAt && !deleted)) throw new Error('Routine not found');
    return row.json;
  }
  async save(routine: Routine) {
    await this.store.query(
      'INSERT INTO routines(id,bot_id,json) VALUES ($1,$2,$3) ON CONFLICT(id) DO UPDATE SET json=excluded.json',
      [routine.id, routine.botId, routine],
    );
    return routine;
  }
  async history(routine: Routine) {
    const rows = await this.store.query<{ json: RoutineOccurrence }>(
      'SELECT json FROM routine_occurrences WHERE routine_id=$1 ORDER BY scheduled_at DESC,id DESC LIMIT 30',
      [routine.id],
    );
    return Promise.all(
      rows.map(async ({ json: occ }) => {
        const { budgetReservation: _budgetReservation, ...visible } = occ;
        if (occ.taskId) {
          const task = await this.store.task(occ.taskId);
          return {
            ...visible,
            status: task.status,
            ...(task.cancelReason ? { reason: task.cancelReason } : {}),
            ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
          };
        }
        return visible;
      }),
    );
  }
  async view(routine: Routine) {
    return publicRoutine(routine, await this.history(routine));
  }
  async list(botId: string) {
    return this.store.transaction(async () => {
      await this.access(botId);
      const rows = await this.store.query<{
        json: import('../../shared/contracts/routine.ts').Routine;
      }>(
        "SELECT json FROM routines WHERE bot_id=$1 AND json->>'deletedAt' IS NULL ORDER BY json->>'createdAt',id",
        [botId],
      );
      return {
        routines: await Promise.all(rows.map(({ json }) => this.view(json))),
        automaticRunsEnabled: this.automaticRunsEnabled,
        ...(this.budgetPolicy.enforced
          ? {
              budget: {
                currency: 'USD',
                dailyLimitMicros: this.budgetPolicy.dailyLimitMicros,
                timeZone: this.budgetPolicy.timeZone,
              },
            }
          : {}),
      };
    });
  }
  preview(input: unknown) {
    return { occurrences: nextOccurrences(input, { after: this.now(), count: 5 }) };
  }
  async cancelUnclaimed(routine: Routine, reason: string) {
    for (const task of await this.store.tasks(routine.botId)) {
      if (
        task.routine?.id !== routine.id ||
        task.routine.kind !== 'scheduled' ||
        task.status !== 'queued' ||
        task.attemptId
      )
        continue;
      await this.store.saveTask({
        ...task,
        status: 'cancelled',
        finishedAt: this.now(),
        cancelReason: reason,
      });
    }
  }
  async operate(
    botId: string,
    operation: string,
    value: unknown = {},
    { requestId, sourceTaskId }: { requestId?: string; sourceTaskId?: string } = {},
  ) {
    return this.store.transaction(async () => {
      const args = record(value);
      const access = await this.access(botId),
        key = requestKey(requestId),
        inputHash = hash({
          botId,
          operation,
          args,
          sourceTaskId,
          authorization: access.authorization,
        });
      const [receipt] = await this.store.query<{
        bot_id: string;
        json: { inputHash: string; result: RoutineResult };
      }>('SELECT bot_id,json FROM routine_requests WHERE id=$1', [key]);
      if (receipt) {
        if (receipt.bot_id !== botId || receipt.json.inputHash !== inputHash)
          throw new Error('Routine request ID was reused with different input');
        return receipt.json.result;
      }
      if (sourceTaskId) {
        const source = await this.store.task(sourceTaskId);
        if (source.botId !== botId) throw new Error('Routine task belongs to another bot');
        const root = source.rootId === source.id ? source : await this.store.task(source.rootId);
        if (source.routine?.kind === 'scheduled' || root.routine?.kind === 'scheduled')
          throw new Error('Scheduled work cannot create or change routines');
      }
      const now = this.now();
      let result: RoutineResult;
      if (operation === 'create') {
        const trusted = await this.trusted(botId);
        const input = normalizeRoutine(args);
        await this.store.validateArtifactIds(input.artifactIds);
        const [{ count }] = await this.store.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM routines WHERE json->>'deletedAt' IS NULL",
        );
        if (count >= 200) throw new Error('This Bot Hub has reached its 200 routine limit');
        const next =
          input.enabled && input.trigger !== 'webhook'
            ? nextOccurrences(input, { after: now, count: 1 })[0]
            : null;
        const routine = await this.save({
          ...input,
          id: randomUUID(),
          botId,
          scheduleVersion: 1,
          createdAt: now,
          updatedAt: now,
          nextRunAt: next?.scheduledAt || null,
          nextLocalTime: next?.localTime || null,
          authorization: trusted.authorization,
          configVersion: trusted.configVersion,
          approvedConfiguration: trusted.configuration,
        });
        result = {
          routine: await this.view(routine),
          automaticRunsEnabled: this.automaticRunsEnabled,
        };
      } else {
        const routine = await this.get(botId, text(args.id, 'Routine ID', 120));
        if (operation === 'run') {
          const trusted = await this.trusted(botId);
          if (Object.keys(args).some((key) => key !== 'id'))
            throw new Error('Invalid run arguments');
          const occurrence = {
            id: randomUUID(),
            routineId: routine.id,
            scheduleVersion: routine.scheduleVersion,
            kind: 'manual',
            timeZone: routine.timeZone,
            scheduledAt: new Date(now).toISOString(),
            localTime: new Date(now).toISOString(),
            createdAt: now,
          };
          const saved = await this.enqueue(routine, occurrence, trusted, { manual: true });
          result = { routine: await this.view(routine), occurrence: saved };
        } else {
          if (!['update', 'pause', 'resume', 'delete'].includes(operation))
            throw new Error('Unknown routine operation');
          if (operation !== 'update' && Object.keys(args).some((key) => key !== 'id'))
            throw new Error('Invalid routine arguments');
          // Reading and stopping routines remain available after qualification expires.
          const trusted =
            operation === 'update' || operation === 'resume'
              ? await this.trusted(botId)
              : undefined;
          const { id: _id, ...patch } = args;
          const input = normalizeRoutine(
            operation === 'update' ? patch : { enabled: operation === 'resume' },
            routine,
          );
          await this.store.validateArtifactIds(input.artifactIds);
          const next =
            input.enabled && input.trigger !== 'webhook'
              ? nextOccurrences(input, { after: now, count: 1 })[0]
              : null;
          await this.cancelUnclaimed(
            routine,
            operation === 'delete' ? 'Routine deleted.' : 'Routine changed or paused.',
          );
          const updated = await this.save({
            ...routine,
            ...input,
            scheduleVersion: routine.scheduleVersion + 1,
            updatedAt: now,
            nextRunAt: next?.scheduledAt || null,
            nextLocalTime: next?.localTime || null,
            ...(operation === 'update' && trusted
              ? {
                  authorization: trusted.authorization,
                  configVersion: trusted.configVersion,
                  approvedConfiguration: trusted.configuration,
                }
              : {}),
            ...(operation === 'delete' ? { deletedAt: now } : {}),
          });
          result = {
            routine: await this.view(updated),
            automaticRunsEnabled: this.automaticRunsEnabled,
          };
        }
      }
      await this.store.query('INSERT INTO routine_requests(id,bot_id,json) VALUES ($1,$2,$3)', [
        key,
        botId,
        { inputHash, result },
      ]);
      return result;
    });
  }
  async saveOccurrence(occurrence: RoutineOccurrence) {
    await this.store.query(
      'INSERT INTO routine_occurrences(id,routine_id,schedule_version,kind,scheduled_at,local_time,json) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [
        occurrence.id,
        occurrence.routineId,
        occurrence.scheduleVersion,
        occurrence.kind,
        occurrence.scheduledAt,
        occurrence.localTime,
        occurrence,
      ],
    );
    return occurrence;
  }
  async enqueue(
    routine: Routine,
    occurrence: RoutineOccurrence,
    trusted: Awaited<ReturnType<RoutineService['trusted']>>,
    { manual = false, defer = false } = {},
  ) {
    const tasks = await this.store.tasks(routine.botId);
    const blocking = tasks.find((t) => t.routine?.id === routine.id && activeTask(t));
    let reason = blocking
      ? ['unknown', 'interrupted'].includes(blocking.status)
        ? 'prior_run_needs_attention'
        : 'skipped_overlap'
      : null;
    if (!manual && !reason) {
      if (trusted.bot.paused) reason = 'bot_paused';
      else if (!sameAuthorization(routine.authorization, trusted.authorization))
        reason = 'authorization_changed';
      else if (routine.configVersion !== trusted.configVersion) reason = 'configuration_changed';
      else if (trusted.capabilitiesAvailable === false) reason = 'reconnect_required';
    }
    if (
      !reason &&
      tasks.filter((t: TaskRecord) => ['queued', 'dispatching', 'running'].includes(t.status))
        .length >= 8
    )
      reason = 'queue_full';
    let budgetReservation;
    if (!manual && !reason) {
      if (!this.automaticRunsEnabled) reason = 'automatic_runs_disabled';
      else if (this.budgetPolicy.enforced) {
        const now = this.now(),
          day = budgetDay(now, this.budgetPolicy.timeZone);
        // Conservatively retain full reservations after success/failure/unknown.
        // No expiry or restart can refund unconfirmed spend.
        const [{ committed }] = await this.store.query<{ committed: string }>(
          "SELECT COALESCE(sum((json->'budgetReservation'->>'amountMicros')::bigint),0)::text AS committed FROM routine_occurrences WHERE json->'budgetReservation'->>'day'=$1",
          [day],
        );
        const quote = await this.budgetQuote!({ routine, now, store: this.store });
        const decision = unattendedBudgetDecision({
          policy: this.budgetPolicy,
          now,
          committedMicros: Number(committed),
          quote,
        });
        if (!decision.allowed) reason = decision.reason;
        else budgetReservation = decision.reservation;
      }
    }
    if (reason && defer) return { ...occurrence, status: 'pending', reason };
    if (reason)
      return this.saveOccurrence({
        ...occurrence,
        status: 'skipped',
        reason,
        ...(blocking ? { blockingTaskId: blocking.id } : {}),
      });
    const requestId = `routine-${hash(occurrence.id)}`;
    const options = {
      artifactIds: routine.artifactIds,
      requestId,
      authorization: manual ? trusted.authorization : routine.authorization,
    };
    const task =
      manual && this.submit
        ? await this.submit(routine.botId, routine.prompt, options)
        : await this.store.createTask(routine.botId, routine.prompt, options);
    await this.store.saveTask({
      ...task,
      routine: {
        id: routine.id,
        occurrenceId: occurrence.id,
        scheduleVersion: routine.scheduleVersion,
        kind: occurrence.kind === 'event' ? 'scheduled' : occurrence.kind,
        configVersion: manual ? trusted.configVersion : routine.configVersion,
        ...(budgetReservation ? { budgetReservation } : {}),
      },
    });
    return this.saveOccurrence({
      ...occurrence,
      status: 'queued',
      taskId: task.id,
      ...(budgetReservation ? { budgetReservation } : {}),
    });
  }
  async authorizeTask(task: TaskRecord) {
    if (!task.routine) return;
    const trusted = await this.trusted(task.botId, task.modelConfiguration);
    // Older gateways fingerprinted unset provider/model defaults as null (or omitted
    // provider in standalone execution). Only migrated tasks may use those shapes;
    // every instruction, tool and connector still must match the original hash.
    const { provider: _provider, model: _model, ...other } = trusted.configuration;
    const savedModel = task.modelConfiguration,
      savedVersion = task.routine.configVersion;
    const legacyMatch =
      task.legacyModelConfiguration === true &&
      savedModel &&
      [undefined, null, savedModel.provider].some((provider) =>
        [null, savedModel.model].some(
          (model) =>
            hash({ ...other, ...(provider === undefined ? {} : { provider }), model }) ===
            savedVersion,
        ),
      );
    if (task.routine.configVersion !== trusted.configVersion && !legacyMatch)
      throw new Error(
        'Routine permissions or configuration changed; review the routine before running again.',
      );
    if (task.routine.kind === 'scheduled') {
      if (!this.automaticRunsEnabled)
        throw new Error('Automatic routines are disabled; this task will not be retried.');
      if (
        this.budgetPolicy.enforced &&
        (!task.routine.budgetReservation || task.routine.budgetReservation.expiresAt <= this.now())
      )
        throw new Error(
          'Routine budget reservation is unavailable or expired; this task will not be retried.',
        );
    }
  }
  async tick() {
    if (!this.automaticRunsEnabled) return { automaticRunsEnabled: false, processed: 0 };
    return this.store.transaction(async () => {
      const rows = await this.store.query<{
        json: import('../../shared/contracts/routine.ts').Routine;
      }>(
        "SELECT json FROM routines WHERE json->>'deletedAt' IS NULL AND json->>'enabled'='true' ORDER BY id LIMIT 200",
      );
      let processed = 0;
      for (const { json: routine } of rows) {
        if (routine.trigger === 'webhook') continue;
        const now = this.now(),
          due = dueWindow(routine, now);
        if (!due) continue;
        const trusted = await this.trusted(routine.botId);
        for (const candidate of [due.skipped, due.latest].filter(
          (candidate) => candidate !== null,
        )) {
          const id = occurrenceKey(routine.id, routine.scheduleVersion, candidate.scheduledAt);
          const [exists] = await this.store.query<{ id: string }>(
            'SELECT id FROM routine_occurrences WHERE id=$1',
            [id],
          );
          if (exists) continue;
          const occurrence = {
            ...candidate,
            id,
            routineId: routine.id,
            scheduleVersion: routine.scheduleVersion,
            kind: 'scheduled',
            createdAt: now,
          };
          if (candidate === due.skipped)
            await this.saveOccurrence({
              ...occurrence,
              status: 'skipped',
              reason: 'skipped_misfire',
            });
          else await this.enqueue(routine, occurrence, trusted);
          processed++;
        }
        await this.save({
          ...routine,
          nextRunAt: due.next.scheduledAt,
          nextLocalTime: due.next.localTime,
        });
      }
      return { automaticRunsEnabled: true, processed };
    });
  }
}
