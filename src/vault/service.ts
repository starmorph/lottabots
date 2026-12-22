import { headerScheme } from '../../shared/contracts/bot-credentials.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { TaskRecord } from '../../shared/contracts/entities.ts';
import type { SecretRequest, VaultSecret, VaultState } from '../../shared/contracts/vault.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import type { BotCredentials } from '../credentials/service.ts';
import { fail, requestId } from '../credentials/validation.ts';
import type { Store } from '../store.ts';
import type { SecretContext, VaultCipher } from './cipher.ts';
import { secretSpec, secretValue, secretHeaderTemplate } from './validation.ts';

type Options = {
  cipher: VaultCipher | null;
  authorize: () => Promise<unknown>;
  broker: Pick<BotCredentials, 'binding' | 'operate' | 'state'>;
};
/** Bot IDs always come from authenticated routing or the authorized task, never tool args.
 * No method returns plaintext. Decryption only feeds the existing Render header broker. */
export class BotVault {
  private store: Store;
  private options: Options;
  private busy = new Set<string>();
  constructor(store: Store, options: Options) {
    this.store = store;
    this.options = options;
  }
  withAuthorization(authorize: () => Promise<unknown>) {
    const scoped = new BotVault(this.store, {
      ...this.options,
      authorize: async () => {
        await this.options.authorize();
        await authorize();
      },
    });
    scoped.busy = this.busy;
    return scoped;
  }
  private async authorize(botId: string) {
    await this.options.authorize();
    const bot = await this.store.bot(botId);
    if (bot.deletingAt || bot.deletedAt) fail('bot_unavailable', 'This bot is being deleted.');
  }
  private cipher() {
    if (!this.options.cipher) fail('vault_unavailable', 'Secret storage is not configured.');
    return this.options.cipher;
  }
  private context(secret: VaultSecret): SecretContext {
    if (this.store.tenantScoped && !this.store.workspaceId)
      throw new Error('Missing vault workspace');
    return {
      workspaceId: this.store.workspaceId ?? 'local',
      botId: secret.botId,
      secretId: secret.id,
      version: secret.version,
    };
  }
  async state(botId: string): Promise<VaultState> {
    await this.authorize(botId);
    return {
      available: !!this.options.cipher,
      capabilities: { automaticConnection: true },
      requests: (
        await this.store.query<{ json: SecretRequest }>(
          'SELECT json FROM bot_secret_requests WHERE bot_id=$1 ORDER BY id',
          [botId],
        )
      ).map((r) => r.json),
      secrets: (
        await this.store.query<{ json: VaultSecret }>(
          'SELECT json FROM bot_vault_secrets WHERE bot_id=$1 ORDER BY id',
          [botId],
        )
      ).map((r) => r.json),
    };
  }
  async request(
    botId: string,
    input: unknown,
    operationId: string,
    task: TaskRecord | null = null,
    replaces?: VaultSecret,
  ) {
    this.cipher();
    if (task && (task.botId !== botId || task.routine || task.parentId))
      fail('interactive_only', 'Credential forms require a direct user conversation.');
    const id = createHash('sha256')
      .update(JSON.stringify([botId, task?.id ?? null, operationId]))
      .digest('hex')
      .slice(0, 40);
    const spec = secretSpec(input, replaces?.id ?? id);
    return this.store.transaction(async () => {
      await this.authorize(botId);
      const [old] = await this.store.query<{ json: SecretRequest }>(
        'SELECT json FROM bot_secret_requests WHERE bot_id=$1 AND id=$2',
        [botId, id],
      );
      if (old) {
        if (
          JSON.stringify({
            name: old.json.name,
            purpose: old.json.purpose,
            kind: old.json.kind,
            ...(old.json.access ? { access: old.json.access } : {}),
          }) !== JSON.stringify(spec)
        )
          fail('request_changed', 'This credential request has changed.');
        return old.json;
      }
      if (replaces) await this.replaceable(botId, replaces);
      const state = await this.state(botId);
      if (
        (!replaces && state.secrets.length >= 30) ||
        state.requests.filter((r) => r.status === 'pending' && r.expiresAt > Date.now()).length >= 5
      )
        fail('vault_limit', 'Remove unused secrets or dismiss pending forms first.');
      // Expired and finished requests contain metadata only and are bounded independently of secrets.
      await this.store.query(
        "DELETE FROM bot_secret_requests WHERE bot_id=$1 AND (json->>'expiresAt')::bigint<$2",
        [botId, Date.now() - 86400000],
      );
      const request: SecretRequest = {
        ...spec,
        id,
        botId,
        taskId: task?.id ?? null,
        ...(replaces ? { replaces: { id: replaces.id, version: replaces.version } } : {}),
        createdAt: Date.now(),
        expiresAt: Date.now() + 1800000,
        status: 'pending',
      };
      await this.store.query('INSERT INTO bot_secret_requests(id,bot_id,json) VALUES($1,$2,$3)', [
        id,
        botId,
        request,
      ]);
      await this.store.event(botId, 'vault', `Credential form created: ${id}`);
      return request;
    });
  }
  private async pending(botId: string, id: string) {
    await this.authorize(botId);
    const [row] = await this.store.query<{ json: SecretRequest }>(
      'SELECT json FROM bot_secret_requests WHERE bot_id=$1 AND id=$2',
      [botId, id],
    );
    if (!row || row.json.status !== 'pending' || row.json.expiresAt <= Date.now())
      fail('request_expired', 'This form is closed or expired. Request a new one.');
    if (row.json.taskId) {
      const [latest] = await this.store.query<{ json: TaskRecord }>(
        'SELECT json FROM tasks WHERE bot_id=$1 ORDER BY seq DESC LIMIT 1',
        [botId],
      );
      if (
        !latest ||
        latest.json.id !== row.json.taskId ||
        !['running', 'dispatching', 'completed'].includes(latest.json.status)
      )
        fail('request_expired', 'The task changed or stopped. Request a new credential form.');
    }
    return row.json;
  }
  async save(botId: string, id: string, value: unknown) {
    const request = await this.pending(botId, id);
    const plaintext = secretValue(value, request);
    if (request.replaces) await this.replaceable(botId, request.replaces);
    const item: VaultSecret = {
      id: request.replaces?.id ?? id,
      botId,
      name: request.name,
      purpose: request.purpose,
      kind: request.kind,
      ...(request.access ? { access: request.access } : {}),
      version: randomUUID(),
      requestId: id,
      createdAt: Date.now(),
      status: 'stored',
    };
    const ciphertext = await this.cipher().seal(plaintext, this.context(item));
    return this.store.transaction(async () => {
      await this.pending(botId, id); // Recheck cancellation, membership, expiry and task after encryption.
      if (request.replaces) {
        await this.replaceable(botId, request.replaces);
        await this.store.query(
          'UPDATE bot_vault_secrets SET json=$3,ciphertext=$4 WHERE bot_id=$1 AND id=$2',
          [botId, item.id, item, ciphertext],
        );
      } else {
        await this.store.query(
          'INSERT INTO bot_vault_secrets(id,bot_id,json,ciphertext) VALUES($1,$2,$3,$4)',
          [item.id, botId, item, ciphertext],
        );
      }
      await this.store.query('UPDATE bot_secret_requests SET json=$3 WHERE bot_id=$1 AND id=$2', [
        botId,
        id,
        { ...request, status: 'saved' },
      ]);
      await this.store.event(botId, 'vault', `Credential stored: ${item.id}`);
      // The acknowledgement and ciphertext commit together. A lost HTTP response
      // cannot leave a successful save invisible to the user or future bot turns.
      await this.store.chat(
        botId,
        'assistant',
        `${request.replaces ? 'Replaced' : 'Saved'} ${item.name} securely for this bot. ${item.kind === 'text' ? 'It is stored only; no runtime access was granted.' : 'It is not connected yet.'} You can manage it in Library → Secrets.`,
        { id: `secret-saved-${id}` },
      );
      return item;
    });
  }
  async cancel(botId: string, id: string) {
    return this.store.transaction(async () => {
      await this.authorize(botId);
      await this.store.query(
        "UPDATE bot_secret_requests SET json=json||'{\"status\":\"cancelled\"}'::jsonb WHERE bot_id=$1 AND id=$2 AND json->>'status'='pending'",
        [botId, id],
      );
      return { cancelled: true };
    });
  }
  private async item(botId: string, id: string) {
    await this.authorize(botId);
    const [row] = await this.store.query<{ json: VaultSecret }>(
      'SELECT json FROM bot_vault_secrets WHERE bot_id=$1 AND id=$2',
      [botId, id],
    );
    if (!row) fail('secret_not_found', 'Secret not found for this bot.');
    return row.json;
  }
  private async status(item: VaultSecret, status: VaultSecret['status']) {
    await this.store.transaction(async () => {
      await this.store.query('UPDATE bot_vault_secrets SET json=$3 WHERE bot_id=$1 AND id=$2', [
        item.botId,
        item.id,
        { ...item, status },
      ]);
      await this.store.event(item.botId, 'vault', `Credential ${item.id}: ${status}`);
    });
  }
  async connect(botId: string, id: string) {
    const saved = await this.item(botId, id);
    if (saved.kind !== 'http-header' || !saved.access)
      fail('storage_only', 'This secret is storage-only. No runtime access is available.');
    if (saved.status !== 'stored')
      fail('review_required', 'Review this secret’s connection state first.');
    // First connection provisions isolation; the broker refuses setup until the
    // old sandbox's cleanup is confirmed. Existing private groups update in place.
    if (!(await this.options.broker.binding(botId)))
      await this.options.broker.operate(botId, 'setup', {
        requestId: randomUUID(),
        source: 'base',
      });
    const item = await this.store.transaction(async () => {
      const current = await this.item(botId, id);
      if (current.kind !== 'http-header' || !current.access)
        fail('storage_only', 'This secret is storage-only. No runtime access is available.');
      if (current.status !== 'stored')
        fail('review_required', 'Review this secret’s connection state first.');
      const binding = await this.options.broker.binding(botId);
      if (!binding || binding.status !== 'ready')
        fail('setup_required', 'Prepare this bot’s isolated sandbox in Library → Secrets first.');
      await this.status(current, 'connecting');
      return current;
    });
    let value: Buffer | undefined;
    try {
      // All queries constrain BOTH bot and secret, including plaintext resolution.
      const [row] = await this.store.query<{ ciphertext: string }>(
        'SELECT ciphertext FROM bot_vault_secrets WHERE bot_id=$1 AND id=$2',
        [botId, id],
      );
      if (!row) fail('secret_not_found', 'Secret not found for this bot.');
      value = await this.cipher().open(row.ciphertext, this.context(item));
      await this.authorize(botId);
      await this.options.broker.operate(botId, 'create', {
        requestId: randomUUID(),
        credential: item.access,
        value: secretValue(value.toString(), item),
      });
      await this.authorize(botId);
      await this.store.transaction(async () => {
        await this.status(item, 'connected');
        await this.connectionAcknowledgement(item, true);
      });
      return { connected: true };
    } catch {
      await this.status(item, 'unknown');
      fail(
        'connection_unknown',
        'Connection could not be confirmed. Review saved state before taking another action.',
      );
    } finally {
      value?.fill(0);
    }
  }
  private async connectionAcknowledgement(item: VaultSecret, connected: boolean) {
    const content = connected
      ? `Saved ${item.name} securely and connected it to this bot. It is ready to use for the approved API requests.`
      : `Saved ${item.name} securely, but could not connect it. Review its status in Library → Secrets before continuing.`;
    await this.store.query('UPDATE chats SET json=json||$3::jsonb WHERE bot_id=$1 AND id=$2', [
      item.botId,
      `secret-saved-${item.requestId ?? item.id}`,
      { content },
    ]);
  }
  async reconcile(botId: string, id: string) {
    const item = await this.item(botId, id);
    if (!item.access) fail('storage_only', 'This secret has no broker connection.');
    // Explicit review only: no broker mutation or automatic retry.
    await this.options.broker.operate(botId, 'reconcile', { reviewed: true });
    const state = await this.options.broker.state(botId);
    if (state.available === false || state.status !== 'ready')
      fail('review_required', 'Render credential state is unavailable.');
    await this.authorize(botId);
    const current = state.credentials.find((c) => c.id === item.access?.id);
    const normalize = (access: NonNullable<VaultSecret['access']>) =>
      JSON.stringify({
        domain: access.domain.toLowerCase(),
        enabled: access.enabled,
        methods: [...new Set(access.methods)].sort(),
        paths: [...new Set(access.paths)].sort(),
        header: access.injection.name.toLowerCase(),
        template: access.injection.template ?? '${SECRET}',
      });
    if (current && normalize(current) !== normalize(item.access)) {
      await this.status(item, 'unknown');
      fail(
        'grant_changed',
        'The Render grant differs from the saved form. Remove it in Library → Secrets, then review again.',
      );
    }
    await this.status(item, current ? 'connected' : 'stored');
    return { reviewed: true };
  }
  async disconnect(botId: string, id: string) {
    const item = await this.item(botId, id);
    if (item.status === 'stored') return { disconnected: true };
    if (item.status !== 'connected')
      fail('review_required', 'Review this secret’s connection state first.');
    await this.status(item, 'disconnecting');
    try {
      await this.options.broker.operate(botId, 'delete', {
        requestId: randomUUID(),
        id: item.access?.id,
      });
      await this.authorize(botId);
      await this.status(item, 'stored');
    } catch {
      await this.status(item, 'unknown');
      fail(
        'connection_unknown',
        'Disconnection could not be confirmed. Review Render state before continuing.',
      );
    }
    return { disconnected: true };
  }
  private async replaceable(botId: string, expected: { id: string; version: string }) {
    const item = await this.item(botId, expected.id);
    if (item.status !== 'stored' || item.version !== expected.version)
      fail(
        'replacement_changed',
        'Disconnect this secret first. If it changed, request a new replacement input.',
      );
    return item;
  }
  async replace(botId: string, id: string, operationId: string, task: TaskRecord | null = null) {
    const item = await this.item(botId, id);
    await this.replaceable(botId, item);
    const a = item.access;
    return this.request(
      botId,
      {
        name: item.name,
        purpose: item.purpose,
        kind: item.kind,
        ...(a
          ? {
              domain: a.domain,
              methods: a.methods,
              paths: a.paths,
              header: a.injection.name,
              scheme: headerScheme(a.injection.template),
            }
          : {}),
      },
      operationId,
      task,
      item,
    );
  }
  async format(botId: string, id: string, scheme: unknown) {
    const template = secretHeaderTemplate(scheme),
      item = await this.item(botId, id);
    if (!item.access || !['stored', 'connected'].includes(item.status))
      fail('review_required', 'Choose a stored or connected HTTP secret.');
    const updated = {
      ...item,
      access: { ...item.access, injection: { ...item.access.injection, template } },
    };
    if (item.status === 'connected') {
      await this.status(updated, 'connecting');
      try {
        // Render retains the existing value. Only the fixed public scheme changes.
        await this.options.broker.operate(botId, 'update', {
          requestId: randomUUID(),
          credential: updated.access,
        });
        await this.authorize(botId);
      } catch {
        await this.status(updated, 'unknown');
        fail(
          'connection_unknown',
          'The format change could not be confirmed. Review saved state before continuing.',
        );
      }
    }
    await this.status(updated, item.status);
    return { formatted: true, scheme: headerScheme(template) };
  }
  async tool(task: TaskRecord, name: string, input: unknown, callId: string) {
    await this.authorize(task.botId);
    if (!isRecord(input)) fail('invalid_request', 'Invalid secret tool input.');
    if (name === 'list_secrets') {
      if (Object.keys(input).length) fail('invalid_request', 'Secret listing takes no arguments.');
      const state = await this.state(task.botId);
      return {
        ...state,
        requests: state.requests.filter(
          (r) =>
            r.status === 'pending' &&
            r.expiresAt > Date.now() &&
            (!r.taskId || r.taskId === task.id),
        ),
      };
    }
    if (task.routine || task.parentId)
      fail('interactive_only', 'Secret changes require a direct user conversation.');
    if (
      Object.keys(input).some((k) => !['id', 'action', 'scheme'].includes(k)) ||
      typeof input.id !== 'string' ||
      !/^[a-f0-9]{40}$/.test(input.id) ||
      typeof input.action !== 'string' ||
      !['replace', 'connect', 'disconnect', 'delete', 'cancel', 'review', 'format'].includes(
        input.action,
      ) ||
      (input.action !== 'format' && input.scheme != null)
    )
      fail('invalid_request', 'Invalid secret tool input.');
    const key = `vault:${callId}`,
      fingerprint = JSON.stringify([input.action, input.id, input.scheme ?? null]);
    const previous = await this.store.receipt<{
      fingerprint: string;
      done: boolean;
      result?: unknown;
    }>(task.id, `${key}:done`);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        fail('request_changed', 'Secret tool input changed.');
      if (!previous.done)
        fail(
          'review_required',
          'An earlier secret operation was not confirmed. Inspect saved state; do not repeat it.',
        );
      return previous.result;
    }
    if (await this.store.receipt(task.id, key))
      fail(
        'review_required',
        'An earlier secret operation was not confirmed. Inspect saved state; do not repeat it.',
      );
    // Persist before sending anything to Render. Uncertain calls are never replayed.
    await this.store.saveReceipt(task.id, key, { fingerprint, done: false });
    const result =
      input.action === 'replace'
        ? await this.replace(task.botId, input.id, callId, task)
        : await this.operate(task.botId, input.action, {
            id: input.id,
            ...(input.action === 'format' ? { scheme: input.scheme } : {}),
          });
    await this.options.authorize();
    await this.store.saveReceipt(task.id, `${key}:done`, { fingerprint, done: true, result });
    return result;
  }
  async remove(botId: string, id: string) {
    const item = await this.item(botId, id);
    if (!['stored', 'connected'].includes(item.status))
      fail('review_required', 'Review this secret’s connection state before removal.');
    if (item.status === 'connected') await this.disconnect(botId, id);
    await this.store.transaction(async () => {
      await this.authorize(botId);
      await this.store.query('DELETE FROM bot_vault_secrets WHERE bot_id=$1 AND id=$2', [
        botId,
        id,
      ]);
      await this.store.event(botId, 'vault', `Credential removed: ${id}`);
    });
    return { removed: true };
  }
  async operate(botId: string, action: string, input: unknown) {
    if (!isRecord(input)) fail('invalid_request', 'Invalid secret request.');
    if (this.busy.has(botId)) fail('operation_pending', 'A secret operation is in progress.');
    this.busy.add(botId);
    try {
      if (action === 'request') {
        if (Object.keys(input).some((k) => !['requestId', 'spec'].includes(k)))
          fail('invalid_request', 'Invalid secret request.');
        return await this.request(botId, input.spec, requestId(input.requestId));
      }
      if (
        typeof input.id !== 'string' ||
        !/^[a-f0-9]{40}$/.test(input.id) ||
        Object.keys(input).some(
          (k) =>
            ![
              'id',
              ...(action === 'save' ? ['value', 'deferConnection'] : []),
              ...(action === 'format' ? ['scheme'] : []),
            ].includes(k),
        )
      )
        fail('invalid_request', 'Invalid secret request.');
      if (action === 'format') return await this.format(botId, input.id, input.scheme);
      if (action === 'replace') return await this.replace(botId, input.id, randomUUID());
      if (action === 'disconnect') return await this.disconnect(botId, input.id);
      if (action === 'save') {
        if (input.deferConnection !== undefined && typeof input.deferConnection !== 'boolean')
          fail('invalid_request', 'Invalid connection option.');
        const item = await this.save(botId, input.id, input.value);
        if (item.kind === 'http-header' && !input.deferConnection) {
          try {
            await this.connect(botId, item.id);
          } catch {
            await this.connectionAcknowledgement(item, false);
            return {
              secret: await this.item(botId, item.id),
              connectionError:
                'Saved securely, but connection could not be confirmed. Review its status in Library → Secrets. No connection was retried.',
            };
          }
        }
        return { secret: await this.item(botId, item.id) };
      }
      if (action === 'cancel') return await this.cancel(botId, input.id);
      if (action === 'connect') return await this.connect(botId, input.id);
      if (action === 'review') return await this.reconcile(botId, input.id);
      if (action === 'delete') return await this.remove(botId, input.id);
      fail('invalid_request', 'Unsupported secret operation.');
    } finally {
      this.busy.delete(botId);
    }
  }
  async assertEmpty(botId: string) {
    if (
      this.busy.has(botId) ||
      (await this.store.query('SELECT id FROM bot_vault_secrets WHERE bot_id=$1 LIMIT 1', [botId]))
        .length
    )
      fail('secrets_present', 'Remove this bot’s vault secrets before deleting it.');
  }
}
