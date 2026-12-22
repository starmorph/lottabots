import { randomUUID } from 'node:crypto';
import type {
  BotCredentialState,
  BotSandboxBinding,
} from '../../shared/contracts/bot-credentials.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import type { Store } from '../store.ts';
import { CredentialClient } from './client.ts';
import { CredentialError, credentialId, fail, metadata, requestId, secret } from './validation.ts';

type Options = {
  client: () => CredentialClient;
  authorize: () => Promise<unknown>;
  assertStopped: (botId: string) => void;
};
/** No raw values or hashes of values are persisted. Bindings can never be reassigned. */
export class BotCredentials {
  readonly store: Store;
  private options: Options;
  constructor(store: Store, options: Options) {
    this.store = store;
    this.options = options;
  }
  async binding(botId: string): Promise<BotSandboxBinding | null> {
    await this.store.bot(botId);
    return (
      (
        await this.store.query<{ json: BotSandboxBinding }>(
          'SELECT json FROM bot_sandbox_bindings WHERE bot_id=$1',
          [botId],
        )
      )[0]?.json ?? null
    );
  }
  async #save(binding: BotSandboxBinding) {
    await this.store.query('UPDATE bot_sandbox_bindings SET json=$2 WHERE bot_id=$1', [
      binding.botId,
      binding,
    ]);
  }
  #client(binding?: BotSandboxBinding | null) {
    const client = this.options.client();
    if (binding && binding.ownerId !== client.ownerId)
      fail(
        'group_ownership',
        'The configured Render workspace changed. Existing bot credentials cannot be moved automatically.',
      );
    return client;
  }
  async state(botId: string): Promise<BotCredentialState> {
    await this.options.authorize();
    const binding = await this.binding(botId);
    if (!binding) return { configured: false, status: 'unconfigured', credentials: [] };
    let credentials: BotCredentialState['credentials'] = [],
      message: string | undefined;
    try {
      const client = this.#client(binding);
      if (binding.groupId) {
        credentials = await client.credentials(binding.groupId, binding.groupName);
      }
    } catch (error) {
      message =
        error instanceof CredentialError
          ? error.message
          : 'Credential access could not be checked.';
    }
    await this.options.authorize();
    await this.store.bot(botId);
    return {
      configured: true,
      workspaceId: binding.ownerId,
      groupId: binding.groupId ?? undefined,
      groupName: binding.groupName,
      available: !message,
      ...(message ? { message } : {}),
      status: binding.status,
      credentials,
    };
  }
  async #reserve(botId: string, id: unknown, kind: string) {
    const op = requestId(id);
    return this.store.transaction(async () => {
      await this.options.authorize();
      await this.store.bot(botId);
      // Header grants live in Render's proxy, outside the guest. Once the
      // private group exists, updates do not replace the bot's sandbox.
      const previous = await this.store.query(
        'SELECT id FROM bot_credential_operations WHERE id=$1',
        [op],
      );
      if (previous.length)
        fail(
          'request_used',
          'This request was already submitted. Refresh the saved state; it will not be repeated.',
        );
      const binding = await this.binding(botId);
      if (binding && binding.status !== 'ready')
        fail(
          'outcome_unknown',
          'A previous credential operation needs review before this bot can continue.',
        );
      await this.store.query(
        'INSERT INTO bot_credential_operations(id,bot_id,json) VALUES ($1,$2,$3)',
        [op, botId, { kind, status: 'pending', createdAt: Date.now() }],
      );
      if (binding) await this.#save({ ...binding, status: 'pending', operation: op });
      return { op, binding };
    });
  }
  async #finish(botId: string, op: string, success: boolean) {
    await this.store.transaction(async () => {
      const binding = await this.binding(botId);
      if (binding?.operation !== op) fail('operation_changed', 'Credential operation changed.');
      await this.#save({
        ...binding,
        status: success ? 'ready' : 'unknown',
        operation: success ? null : op,
      });
      await this.store.query(
        'UPDATE bot_credential_operations SET json=json||$2::jsonb WHERE id=$1',
        [op, { status: success ? 'completed' : 'unknown', finishedAt: Date.now() }],
      );
    });
  }
  async setup(botId: string, value: unknown) {
    if (
      !isRecord(value) ||
      value.source !== 'base' ||
      Object.keys(value).some((k) => !['requestId', 'source'].includes(k))
    )
      fail('invalid_request', 'Confirm a fresh isolated sandbox to set up this bot.');
    await this.options.authorize();
    await this.store.bot(botId);
    const client = this.#client();
    // Read-only gate before provisioning a group. Do not infer enablement from group access.
    const groups = await client.groups();
    const defaultGroup = groups.find((group) => group.isDefault);
    if (!defaultGroup || defaultGroup.name.startsWith('render-bot-'))
      fail(
        'setup_required',
        'Create an empty default sandbox group in Render before setting up bot credentials. Bot credential groups must never become the shared default.',
      );
    await client.assertEmptyGroup(defaultGroup.id);
    const op = requestId(value.requestId);
    const pending: BotSandboxBinding = {
      botId,
      ownerId: client.ownerId,
      groupName: `render-bot-${randomUUID()}`,
      groupId: null,
      status: 'pending',
      operation: op,
      source: 'base',
    };
    await this.store.transaction(async () => {
      await this.options.authorize();
      await this.store.bot(botId);
      this.options.assertStopped(botId);
      if (await this.binding(botId))
        fail('already_configured', 'This bot already has a group or a setup that needs review.');
      if (
        (await this.store.query('SELECT id FROM bot_credential_operations WHERE id=$1', [op]))
          .length
      )
        fail('request_used', 'This request was already submitted.');
      await this.store.query(
        'INSERT INTO bot_credential_operations(id,bot_id,json) VALUES ($1,$2,$3)',
        [op, botId, { kind: 'setup', status: 'pending', createdAt: Date.now() }],
      );
      await this.store.query('INSERT INTO bot_sandbox_bindings(bot_id,json) VALUES ($1,$2)', [
        botId,
        pending,
      ]);
    });
    try {
      await this.options.authorize();
      const group = await client.createGroup(pending.groupName);
      await this.#save({ ...pending, groupId: group.id });
      await client.credentials(group.id, pending.groupName);
      await this.options.authorize();
      await this.#finish(botId, op, true);
    } catch (error) {
      await this.#finish(botId, op, false);
      throw error;
    }
    return this.state(botId);
  }
  async change(botId: string, action: string, value: unknown) {
    if (
      !isRecord(value) ||
      Object.keys(value).some((k) => !['requestId', 'credential', 'value', 'id'].includes(k))
    )
      fail('invalid_request', 'Invalid credential request.');
    if (action !== 'delete' && action !== 'create' && action !== 'update')
      fail('invalid_request', 'Unsupported credential action.');
    const token = value.value === undefined ? undefined : secret(value.value);
    if (action === 'create' && token === undefined)
      fail('invalid_secret', 'A secret value is required.');
    const change =
      action === 'delete'
        ? ({ action, key: credentialId(value.id) } as const)
        : ({ action, config: metadata(value.credential), value: token } as const);
    const current = await this.binding(botId);
    if (!current?.groupId) fail('setup_required', 'Set up this bot’s isolated sandbox first.');
    const client = this.#client(current);
    const { op, binding } = await this.#reserve(botId, value.requestId, action);
    if (!binding?.groupId) fail('setup_required', 'Missing isolated sandbox group.');
    try {
      await this.options.authorize();
      await client.change(binding.groupId, binding.groupName, change, () =>
        this.options.authorize(),
      );
      await this.options.authorize();
      await this.#finish(botId, op, true);
    } catch (error) {
      await this.#finish(botId, op, false);
      throw error;
    }
    return this.state(botId);
  }
  /** Explicit operator acknowledgement. Read/reconcile only; never replays a mutation. */
  async reconcile(botId: string, value: unknown) {
    if (
      !isRecord(value) ||
      value.reviewed !== true ||
      Object.keys(value).some((k) => k !== 'reviewed')
    )
      fail(
        'review_required',
        'Review the saved configuration in Render before acknowledging the outcome.',
      );
    await this.options.authorize();
    const binding = await this.store.transaction(async () => {
      this.options.assertStopped(botId);
      return this.binding(botId);
    });
    if (!binding || binding.status === 'ready') return this.state(botId);
    if (binding.status === 'pending' && this.#running.has(botId))
      fail('operation_pending', 'The credential operation is still running.');
    if (binding.status === 'pending' && binding.operation) {
      const [operation] = await this.store.query<{ json: { kind: string } }>(
        'SELECT json FROM bot_credential_operations WHERE id=$1',
        [binding.operation],
      );
      if (operation?.json.kind === 'delete-bot')
        fail(
          'deletion_pending',
          'Bot deletion is pending. Retry deletion instead of reopening credential access.',
        );
    }
    const client = this.#client(binding);
    let id = binding.groupId;
    if (!id) {
      const matches = (await client.groups()).filter((g) => g.name === binding.groupName);
      if (matches.length !== 1)
        fail(
          'outcome_unknown',
          'Group creation remains uncertain. Inspect Render using the recorded group name; do not create another group automatically.',
        );
      id = matches[0].id;
    }
    await client.credentials(id, binding.groupName);
    await this.store.transaction(async () => {
      await this.options.authorize();
      this.options.assertStopped(botId);
      const latest = await this.binding(botId);
      if (latest?.operation !== binding.operation)
        fail('operation_changed', 'Credential operation changed.');
      await this.#save({ ...binding, groupId: id, status: 'ready', operation: null });
    });
    return this.state(botId);
  }
  #running = new Set<string>();
  async operate(botId: string, action: string, value: unknown) {
    if (this.#running.has(botId))
      fail('operation_pending', 'A credential operation is already running.');
    if (action === 'reconcile') return this.reconcile(botId, value);
    this.#running.add(botId);
    try {
      return action === 'setup'
        ? await this.setup(botId, value)
        : await this.change(botId, action, value);
    } finally {
      this.#running.delete(botId);
    }
  }
  async agentAccess(botId: string) {
    const binding = await this.binding(botId);
    if (!binding || binding.status !== 'ready') return [];
    try {
      const state = await this.state(botId);
      return state.credentials
        .filter((c) => c.enabled)
        .map(({ id, domain, methods, paths }) => ({ id, domain, methods, paths }));
    } catch {
      return [];
    }
  }
  async sealForDeletion(botId: string) {
    const [bot] = await this.store.query<{ json: { deletedAt?: number } }>(
      'SELECT json FROM bots WHERE id=$1',
      [botId],
    );
    if (bot?.json.deletedAt) return;
    const binding = (
      await this.store.query<{ json: BotSandboxBinding }>(
        'SELECT json FROM bot_sandbox_bindings WHERE bot_id=$1',
        [botId],
      )
    )[0]?.json;
    if (binding?.status === 'pending' && binding.operation) {
      const [operation] = await this.store.query<{ json: { kind: string } }>(
        'SELECT json FROM bot_credential_operations WHERE id=$1',
        [binding.operation],
      );
      if (operation?.json.kind === 'delete-bot') return;
    }
    if (!binding) return;
    const { op } = await this.#reserve(botId, randomUUID(), 'delete-bot');
    try {
      const client = this.#client(binding);
      if (!binding.groupId)
        fail('outcome_unknown', 'Resolve group creation before deleting this bot.');
      if ((await client.credentials(binding.groupId, binding.groupName)).length) {
        await this.#finish(botId, op, true);
        fail('credentials_present', 'Remove this bot’s saved credentials before deleting it.');
      }
      // Leave a durable fence. The mapping survives deletion and can never be reassigned.
    } catch (error) {
      const current = await this.binding(botId);
      if (current?.operation === op) await this.#finish(botId, op, false);
      throw error;
    }
  }
  /** Recheck inside the deletion transaction, closing the unconfigured/setup race. */
  async assertDeletionSealed(botId: string) {
    const [binding] = await this.store.query<{ json: BotSandboxBinding }>(
      'SELECT json FROM bot_sandbox_bindings WHERE bot_id=$1',
      [botId],
    );
    if (!binding) return;
    const [operation] = await this.store.query<{ json: { kind: string } }>(
      'SELECT json FROM bot_credential_operations WHERE id=$1',
      [binding.json.operation],
    );
    if (binding.json.status !== 'pending' || operation?.json.kind !== 'delete-bot')
      fail(
        'operation_changed',
        'Credential setup changed while deleting. Review its state and retry deletion.',
      );
  }
  async allocation(botId: string) {
    const binding = await this.binding(botId);
    if (!binding) return null;
    if (binding.status !== 'ready' || !binding.groupId)
      fail('outcome_unknown', 'Review this bot’s credential setup before starting its sandbox.');
    const client = this.#client(binding);
    return {
      groupId: binding.groupId,
      ownerId: client.ownerId,
      groupName: binding.groupName,
      source: 'base' as const,
    };
  }
}
