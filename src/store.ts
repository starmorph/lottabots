import { WorkspaceChanges, noteChange } from './storage/live-changes.ts';
import type { WorkspaceTopic } from '../shared/contracts/live-changes.ts';
import { createProjectDriveTables } from './project-drives/schema.ts';
import { createWorkspaceFeatureTables } from './catalog/schema.ts';
import { createNotificationTables } from './notifications/schema.ts';
import { loadModelCatalog } from './providers/catalog.ts';
import { createVaultTables } from './vault/schema.ts';
import { deploymentModel } from './providers/configuration.ts';
import * as modelSettings from './storage/model-settings.ts';
import { randomUUID } from 'node:crypto';
import {
  createOwnershipTable,
  claimOwnership,
  ownershipConflictMessage,
  type Ownership,
} from './hosted/ownership.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { defaultAvatar } from '../shared/contracts/avatar.ts';
import type {
  ArtifactRecord,
  Authorization,
  BotRecord,
  ChatRecord,
  TaskRecord,
} from '../shared/contracts/entities.ts';
import {
  PERSONAL_TEMPLATE,
  ONBOARDING_TEMPLATE,
  BOT_BUILDER_TEMPLATE,
  PUBLIC_COMMS_TEMPLATE,
} from '../shared/contracts/bot-templates.ts';
import { createCredentialTables } from './credentials/schema.ts';
import { createFileTables } from './files/schema.ts';
import { createResultTables } from './results/schema.ts';
import { createRecoveryPayloadTables } from './results/journal-schema.ts';
import { migrateBotProfile } from './legacy-bot-profiles.ts';
import { createNoteTables } from './notes/schema.ts';
import { createReminderTables } from './reminders/schema.ts';
import { createRoutineTables } from './routines/schema.ts';
import type { Session } from './session.ts';
import type { Skill } from './skills/catalog.ts';
import { bundledSkills, skillSummary } from './skills/catalog.ts';
import * as artifacts from './storage/artifacts.ts';
import { readObject, type ArtifactObjects } from './storage/artifact-objects.ts';
import * as bots from './storage/bots.ts';
import * as desktops from './storage/desktops.ts';
import * as messages from './storage/messages.ts';
import { workspaceHistory } from './storage/workspace-history.ts';
import * as skills from './storage/skills.ts';
import * as tasks from './storage/tasks.ts';
import { insertOnboardingWelcome } from './storage/starter-welcome.ts';

// Stable standalone IDs preserve identity compatibility; tenant starters get fresh IDs.
export const BOT_DEFAULTS = [
  { id: 'onboarding', template: ONBOARDING_TEMPLATE, color: 'blue' },
  { id: 'scout', template: PERSONAL_TEMPLATE, color: 'green' },
  { id: 'maker', template: BOT_BUILDER_TEMPLATE, color: 'orange' },
  { id: 'reviewer', template: PUBLIC_COMMS_TEMPLATE, color: 'blue' },
].map(({ id, template, color }) => ({
  id,
  ...template.profile,
  templateId: template.id,
  color,
  role: '',
  profileVersion: 1,
  toolPolicyVersion: 1,
  toolPolicyRevision: 1,
}));
export function text(value: unknown, name: string, max = 8000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0'))
    throw new Error(`${name} must contain 1–${max} characters`);
  return value.trim();
}
// One relay owns a database. Short transactions serialize its state changes;
// remote dispatches and desktop commands must never hold this connection open.
export class Store {
  readonly changes = new WorkspaceChanges();
  defaultModel = deploymentModel();
  modelCatalog = loadModelCatalog();
  async modelSettings() {
    return modelSettings.modelSettings.call(this);
  }
  async updateModelSettings(input: unknown) {
    return modelSettings.updateModelSettings.call(this, input);
  }
  declare ownership: Ownership;
  declare client: pg.Client | null;
  declare scope: AsyncLocalStorage<{ active: boolean; changes: Set<WorkspaceTopic> }>;
  declare tail: Promise<void>;
  declare protected _failure: Error | null | undefined;
  declare protected _closed: boolean | undefined;
  get failure() {
    return this._failure;
  }
  set failure(value: Error | null | undefined) {
    this._failure = value;
  }
  get closed() {
    return this._closed;
  }
  set closed(value: boolean | undefined) {
    this._closed = value;
  }
  declare tenantScoped?: boolean;
  declare workspaceId?: string;
  declare artifactObjects?: ArtifactObjects;
  async assertMembership(_context: Authorization | undefined): Promise<unknown> {
    throw new Error('Membership requires a tenant store');
  }

  static async open(
    connectionString: string,
    {
      schema = 'public',
      ownerId = randomUUID(),
      artifactObjects,
    }: { schema?: string; ownerId?: string; artifactObjects?: ArtifactObjects } = {},
  ) {
    if (!connectionString) throw new Error('Set DATABASE_URL or run npm run db:start');
    if (!/^[a-z][a-z0-9_]*$/.test(schema)) throw new Error('Invalid database schema');
    const client = new pg.Client({
      connectionString,
      options: `-c search_path=${schema}`,
      application_name: 'render-bots',
      connectionTimeoutMillis: 5000,
    });
    const store = new Store(client);
    store.artifactObjects = artifactObjects;
    client.on('error', (error) => {
      store.failure = error;
    });
    try {
      await client.connect();
      const lock = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended(current_database() || '.' || current_schema(), 0)) AS acquired",
      );
      if (!lock.rows[0].acquired) throw new Error(ownershipConflictMessage);
      if (
        (
          await client.query<{ tenant_schema: string | null }>(
            "SELECT to_regclass('tenant_schema') AS tenant_schema",
          )
        ).rows[0].tenant_schema
      )
        throw new Error('Tenant database requires tenant mode; legacy shared access is forbidden');
      await createOwnershipTable(client);
      store.ownership = await claimOwnership(client, ownerId);
      await client.query(`
        CREATE TABLE IF NOT EXISTS bots (seq BIGSERIAL UNIQUE, id TEXT PRIMARY KEY, json JSONB NOT NULL);
        CREATE TABLE IF NOT EXISTS chats (seq BIGSERIAL PRIMARY KEY, id TEXT UNIQUE NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id), json JSONB NOT NULL);
        CREATE TABLE IF NOT EXISTS tasks (seq BIGSERIAL UNIQUE, id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id), created_at BIGINT NOT NULL, json JSONB NOT NULL);
        CREATE TABLE IF NOT EXISTS desktops (seq BIGSERIAL UNIQUE, id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id), json JSONB NOT NULL);
        CREATE TABLE IF NOT EXISTS artifacts (seq BIGSERIAL UNIQUE, id TEXT PRIMARY KEY, created_at BIGINT NOT NULL, json JSONB NOT NULL, content BYTEA NOT NULL);
        CREATE TABLE IF NOT EXISTS receipts (task_id TEXT NOT NULL, call_id TEXT NOT NULL, json JSONB NOT NULL, PRIMARY KEY(task_id,call_id));
        CREATE TABLE IF NOT EXISTS bot_skills (bot_id TEXT NOT NULL REFERENCES bots(id), name TEXT NOT NULL, json JSONB NOT NULL, PRIMARY KEY(bot_id,name));
        CREATE TABLE IF NOT EXISTS skill_operations (task_id TEXT NOT NULL REFERENCES tasks(id), call_id TEXT NOT NULL, json JSONB NOT NULL, PRIMARY KEY(task_id,call_id));
        CREATE TABLE IF NOT EXISTS events (seq BIGSERIAL PRIMARY KEY, bot_id TEXT NOT NULL, json JSONB NOT NULL);
        CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, task_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS migrations (id TEXT PRIMARY KEY, json JSONB NOT NULL);
        CREATE INDEX IF NOT EXISTS chats_bot_seq ON chats(bot_id,seq);
        CREATE INDEX IF NOT EXISTS tasks_bot_created ON tasks(bot_id,created_at,seq);
        CREATE INDEX IF NOT EXISTS events_bot_seq ON events(bot_id,seq);
      `);
      await modelSettings.createModelSettingsTable(client);
      await createCredentialTables(client);
      await createVaultTables(client);
      await createResultTables(client);
      await createRecoveryPayloadTables(client);
      await createRoutineTables(client);
      await createNoteTables(client);
      await createFileTables(client);
      await createReminderTables(client);
      await createNotificationTables(client);
      await createWorkspaceFeatureTables(client);
      await createProjectDriveTables(client);
      await store.transaction(async () => {
        const [initialized] = await store.query<{ id: string }>(
          "SELECT id FROM migrations WHERE id='initial-bots-v1'",
        );
        if (!initialized) {
          if (!(await store.bots()).length) {
            for (const bot of BOT_DEFAULTS) {
              await store.query('INSERT INTO bots(id,json) VALUES ($1,$2)', [
                bot.id,
                {
                  ...bot,
                  paused: false,
                  createdAt: Date.now(),
                  ...(bot.templateId === 'onboarding'
                    ? {
                        onboarding: {
                          version: 1,
                          startedAt: Date.now(),
                          explored: {},
                          completed: {},
                        },
                      }
                    : {}),
                },
              ]);
              if (bot.id === 'onboarding') await insertOnboardingWelcome(store, bot.id);
            }
          }
          await store.query("INSERT INTO migrations(id,json) VALUES ('initial-bots-v1',$1)", [
            { initialized: true },
          ]);
        }
        // Per-record version also handles profiles imported after DB creation.
        for (const bot of await store.bots()) {
          const profile = bot.profileVersion === undefined ? migrateBotProfile(bot) : bot;
          if (profile !== bot || !bot.avatar)
            await store.saveBot({ ...profile, avatar: bot.avatar ?? defaultAvatar(bot.id) });
        }
        await store.migrateToolPolicies();
      });
      return store;
    } catch (error) {
      await client.end().catch(() => {});
      throw error;
    }
  }
  constructor(client: pg.Client | null) {
    this.client = client;
    this.scope = new AsyncLocalStorage();
    this.tail = Promise.resolve();
  }
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.scope.getStore()?.active) return fn();
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    const scope = { active: true, changes: new Set<WorkspaceTopic>() };
    try {
      if (this.failure)
        throw new Error(
          'Postgres connection lost. Restart the app; uncertain operations will not be retried.',
        );
      await this.client!.query('BEGIN');
      const result = await this.scope.run(scope, fn);
      await this.client!.query('COMMIT');
      scope.active = false;
      for (const change of scope.changes) this.changes.publish(change);
      return result;
    } catch (error) {
      await this.client!.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      scope.active = false;
      release();
    }
  }
  async query<Row extends pg.QueryResultRow = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ): Promise<Row[]> {
    const scope = this.scope.getStore();
    if (!scope?.active) return this.transaction(() => this.query<Row>(sql, values));
    const result = await this.client!.query<Row>(sql, values);
    if (result.command !== 'SELECT' && result.rowCount) noteChange(scope.changes, sql);
    return result.rows;
  }
  async bots(input0 = {}): ReturnType<typeof bots.bots> {
    return bots.bots.call(this, input0);
  }
  async bot(id: string, input1 = {}): ReturnType<typeof bots.bot> {
    return bots.bot.call(this, id, input1);
  }
  async updateBotSidebar(id: string, input: unknown): ReturnType<typeof bots.updateBotSidebar> {
    return bots.updateBotSidebar.call(this, id, input);
  }
  async saveBot<T extends BotRecord | import('../shared/contracts/entities.ts').BotTombstone>(
    bot: T,
  ): Promise<T> {
    await this.query('UPDATE bots SET json=$1 WHERE id=$2', [bot, bot.id]);
    return bot;
  }
  async migrateToolPolicies(): ReturnType<typeof bots.migrateToolPolicies> {
    return bots.migrateToolPolicies.call(this);
  }
  async updateBotProfile(id: string, value: unknown): ReturnType<typeof bots.updateBotProfile> {
    return bots.updateBotProfile.call(this, id, value);
  }
  async createBot(value: unknown, requestId: string): ReturnType<typeof bots.createBot> {
    return bots.createBot.call(this, value, requestId);
  }
  async skills(botId: string, full: true): Promise<Skill[]>;
  async skills(botId: string, full?: false): Promise<ReturnType<typeof skillSummary>[]>;
  async skills(botId: string, full = false) {
    await this.bot(botId);
    const installed = (
      await this.query<{ json: import('./skills/catalog.ts').Skill }>(
        'SELECT json FROM bot_skills WHERE bot_id=$1 ORDER BY name',
        [botId],
      )
    ).map((r) => r.json);
    const skills = [...bundledSkills, ...installed];
    return full ? skills : skills.map(skillSummary);
  }
  async skillOperation(taskId: string, callId: string): ReturnType<typeof skills.skillOperation> {
    return skills.skillOperation.call(this, taskId, callId);
  }
  async saveSkillOperation(
    operation: import('../shared/contracts/skill-operation.ts').SkillOperationRecord,
  ): ReturnType<typeof skills.saveSkillOperation> {
    return skills.saveSkillOperation.call(this, operation);
  }
  async installSkills(
    botId: string,
    items: unknown,
    provenance: {
      source?: string;
      revision?: string;
      cliVersion?: string;
      taskId?: string;
      callId?: string;
    },
  ): ReturnType<typeof skills.installSkills> {
    return skills.installSkills.call(this, botId, items, provenance);
  }
  workspaceHistory() {
    return workspaceHistory(this);
  }
  async chats(botId: string, limit = 500): ReturnType<typeof messages.chats> {
    return messages.chats.call(this, botId, limit);
  }
  async chatMessage(botId: string, id: string): ReturnType<typeof messages.chatMessage> {
    return messages.chatMessage.call(this, botId, id);
  }
  async setReaction(
    botId: string,
    messageId: string,
    emoji: string,
    active: boolean,
  ): ReturnType<typeof messages.setReaction> {
    return messages.setReaction.call(this, botId, messageId, emoji, active);
  }
  async chat(
    botId: string,
    kind: string,
    content: unknown,
    extra: Partial<ChatRecord> = {},
  ): ReturnType<typeof messages.chat> {
    return messages.chat.call(this, botId, kind, content, extra);
  }
  async event(
    botId: string,
    kind: string,
    content: unknown,
    metadata: Record<string, unknown> = {},
  ): ReturnType<typeof messages.event> {
    return messages.event.call(this, botId, kind, content, metadata);
  }
  async events(botId: string): ReturnType<typeof messages.events> {
    return messages.events.call(this, botId);
  }
  async updateReply(
    task: TaskRecord,
    content: unknown,
    metadata: unknown = {},
  ): ReturnType<typeof messages.updateReply> {
    return messages.updateReply.call(this, task, content, metadata);
  }
  async migrateTaskModels() {
    return tasks.migrateTaskModels.call(this);
  }
  async tasks(botId?: string): ReturnType<typeof tasks.tasks> {
    return tasks.tasks.call(this, botId);
  }
  async dispatchTasks(botId: string): ReturnType<typeof tasks.dispatchTasks> {
    return tasks.dispatchTasks.call(this, botId);
  }
  async recentTasks(botId: string, limit = 100): ReturnType<typeof tasks.recentTasks> {
    return tasks.recentTasks.call(this, botId, limit);
  }
  async task(id: string): ReturnType<typeof tasks.task> {
    return tasks.task.call(this, id);
  }
  async saveTask(t: TaskRecord): ReturnType<typeof tasks.saveTask> {
    return tasks.saveTask.call(this, t);
  }
  async requestedTask(
    botId: string,
    requestId: string | undefined,
    parentId: string | null = null,
  ): ReturnType<typeof tasks.requestedTask> {
    return tasks.requestedTask.call(this, botId, requestId, parentId);
  }
  async validateArtifactIds(ids: unknown = []): ReturnType<typeof artifacts.validateArtifactIds> {
    return artifacts.validateArtifactIds.call(this, ids);
  }
  async createTask(
    botId: string,
    prompt: string,
    input2: {
      artifactIds?: string[];
      parentId?: string | null;
      requestId?: string;
      authorization?: Authorization;
      replyToId?: string | null;
    } = {},
  ): ReturnType<typeof tasks.createTask> {
    return tasks.createTask.call(this, botId, prompt, input2);
  }
  async finishTask(
    id: string,
    status: string,
    result: unknown,
  ): ReturnType<typeof tasks.finishTask> {
    return tasks.finishTask.call(this, id, status, result);
  }
  async artifacts() {
    return (
      await this.query<{ json: import('../shared/contracts/entities.ts').ArtifactRecord }>(
        "SELECT json - 'publicShare' - 'objectStorage' AS json FROM artifacts ORDER BY created_at DESC,seq DESC LIMIT 500",
      )
    ).map((r) => r.json);
  }
  async artifact(id: string, withContent: true): Promise<ArtifactRecord & { content: Buffer }>;
  async artifact(id: string, withContent?: false): Promise<ArtifactRecord>;
  async artifact(id: string, withContent = false) {
    const [r] = await this.query<{
      json: import('../shared/contracts/entities.ts').ArtifactRecord;
      content: Buffer;
      object_storage: unknown;
    }>(
      `SELECT json - 'publicShare' - 'objectStorage' AS json${withContent ? ",content,json->'objectStorage' AS object_storage" : ''} FROM artifacts WHERE id=$1`,
      [id],
    );
    if (!r) throw new Error('Artifact not found');
    if (!withContent) return r.json;
    const content =
      r.object_storage == null
        ? r.content
        : await readObject(this.artifactObjects, r.object_storage, r.json, this.workspaceId);
    return { ...r.json, content };
  }
  async saveArtifact(input0: {
    replacesArtifactId?: string;
    name: string;
    content: string | Buffer;
    mime?: string;
    botId?: string | null;
    taskId?: string | null;
    description?: string;
  }): ReturnType<typeof artifacts.saveArtifact> {
    return artifacts.saveArtifact.call(this, input0);
  }
  async removeArtifact(id: string): ReturnType<typeof artifacts.removeArtifact> {
    return artifacts.removeArtifact.call(this, id);
  }
  async saveDesktop(s: Session): ReturnType<typeof desktops.saveDesktop> {
    return desktops.saveDesktop.call(this, s);
  }
  async desktops(): ReturnType<typeof desktops.desktops> {
    return desktops.desktops.call(this);
  }
  async recover(): ReturnType<typeof desktops.recover> {
    return desktops.recover.call(this);
  }
  async receipt<T = unknown>(taskId: string, callId: string): Promise<T | null> {
    return (
      (
        await this.query<{ json: T }>('SELECT json FROM receipts WHERE task_id=$1 AND call_id=$2', [
          taskId,
          callId,
        ])
      )[0]?.json || null
    );
  }
  async putRecoveryReceipt(taskId: string, callId: string, result: unknown) {
    if (!callId.startsWith('__recovery_v1__:'))
      throw new Error('Invalid recovery receipt namespace');
    await this.task(taskId);
    await this.query(
      'INSERT INTO receipts(task_id,call_id,json) VALUES ($1,$2,$3) ON CONFLICT(task_id,call_id) DO UPDATE SET json=excluded.json',
      [taskId, callId, result],
    );
  }
  async saveReceipt(taskId: string, callId: string, result: unknown) {
    await this.query('INSERT INTO receipts(task_id,call_id,json) VALUES ($1,$2,$3)', [
      taskId,
      callId,
      result,
    ]);
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.tail;
    await this.client!.end();
  }
}
