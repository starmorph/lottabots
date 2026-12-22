import { randomUUID } from 'node:crypto';
import type { Store } from '../store.ts';
import type { TaskRecord } from '../../shared/contracts/entities.ts';
import {
  normalizeActionPolicy,
  type ActionCategory,
  type ActionPolicy,
  type ActionRequest,
} from '../../shared/contracts/action-review.ts';
import { recoveryHash } from '../recovery/service.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import { fields, identifier } from '../catalog/validation.ts';

export function actionCategory(tool: string): ActionCategory | undefined {
  if (['run_command', 'run_skill', 'install_skill', 'coding_agent'].includes(tool))
    return 'commands';
  if (tool === 'computer') return 'computer';
  if (tool === 'call_connector_tool') return 'connectors';
  if (['create_bot', 'update_bot', 'import_bot_template', 'sync_shared_skill'].includes(tool))
    return 'bot_setup';
  if (
    [
      'create_drive_file',
      'edit_drive_file',
      'publish_drive_file',
      'write_file',
      'patch_file',
      'move_file',
      'delete_file',
      'import_file',
      'publish_file',
      'create_document',
    ].includes(tool)
  )
    return 'files';
  if (
    /^(create|update|pause|resume|delete)_routine$/.test(tool) ||
    tool === 'create_webhook_trigger'
  )
    return 'automation';
  if (['publish_bot_template', 'publish_shared_skill', 'set_library_published'].includes(tool))
    return 'library';
  return undefined;
}

export async function readActionPolicy(store: Store, botId: string): Promise<ActionPolicy> {
  await store.bot(botId);
  return (
    (
      await store.query<{ json: ActionPolicy }>(
        'SELECT json FROM bot_action_rules WHERE bot_id=$1',
        [botId],
      )
    )[0]?.json ?? { version: 0, defaultDecision: 'allow', rules: [] }
  );
}
export async function saveActionPolicy(store: Store, botId: string, value: unknown) {
  return store.transaction(async () => {
    const input = normalizeActionPolicy(value);
    const previous = await readActionPolicy(store, botId);
    if (input.version !== previous.version)
      throw new Error('Action rules changed. Reload before saving.');
    const policy = { ...input, version: input.version + 1 };
    await store.query(
      `INSERT INTO bot_action_rules(bot_id,json) VALUES ($1,$2) ON CONFLICT(${store.tenantScoped ? 'workspace_id,' : ''}bot_id) DO UPDATE SET json=excluded.json`,
      [botId, policy],
    );
    return policy;
  });
}

export async function listActionRequests(store: Store, botId: string) {
  await store.bot(botId);
  return (
    await store.query<{ json: ActionRequest }>(
      "SELECT json FROM bot_action_requests WHERE bot_id=$1 ORDER BY (json->>'createdAt')::bigint DESC LIMIT 100",
      [botId],
    )
  ).map(({ json }) => json);
}

/** Called after task/worker/tool/epoch checks, inside the action's reservation transaction.
 * A blocked decision is returned (not thrown) so its queue record commits. */
export async function reviewAction(
  store: Store,
  task: TaskRecord,
  input: { name: string; args: Record<string, unknown>; callId: string; epoch?: number },
) {
  const category = actionCategory(input.name);
  if (!category) return null;
  const policy = await readActionPolicy(store, task.botId);
  const matches = policy.rules.filter(
    (rule) =>
      rule.category === category &&
      (!rule.tool ||
        rule.tool === input.name ||
        (input.name === 'call_connector_tool' && rule.tool === input.args.toolName)) &&
      (!rule.connectionId || rule.connectionId === input.args.connectionId),
  );
  const decision = matches.some((rule) => rule.decision === 'deny')
    ? 'deny'
    : matches.some((rule) => rule.decision === 'ask')
      ? 'ask'
      : matches.length
        ? 'allow'
        : policy.defaultDecision;
  if (decision === 'allow') return null;
  if (decision === 'deny')
    return {
      error: 'This action is denied by your action rules. Nothing was executed.',
      code: 'action_denied',
    };
  if (!task.attemptId || !task.executionId)
    throw new Error('Action review requires a current worker');
  const bot = await store.bot(task.botId);
  const digest = recoveryHash({
    name: input.name,
    args: input.args,
    ...(input.name === 'computer'
      ? { sessionId: task.sessionId, epoch: input.epoch ?? task.desktopEpoch }
      : {}),
  });
  const requests = await listActionRequests(store, task.botId);
  const now = Date.now();
  const same = (request: ActionRequest) =>
    request.digest === digest &&
    request.policyVersion === policy.version &&
    request.toolPolicyRevision === bot.toolPolicyRevision &&
    request.expiresAt > now;
  const denied = requests.find(
    (request) => same(request) && request.status === 'denied' && request.taskId === task.id,
  );
  if (denied)
    return {
      error: 'The user denied this action. Do not request it again in this task.',
      code: 'action_denied',
    };
  const consumed = requests.find(
    (request) =>
      same(request) &&
      request.status === 'consumed' &&
      request.consumedBy?.taskId === task.id &&
      request.consumedBy.callId === input.callId,
  );
  if (consumed)
    return {
      error: 'This approved action was already dispatched or reserved. It will not be replayed.',
      code: 'approval_consumed',
    };
  const approved = requests.find((request) => same(request) && request.status === 'approved');
  if (approved) {
    if (approved.taskId === task.id)
      return {
        error: 'Approved. Send a new message to continue with a fresh authorized task.',
        code: 'approval_required',
      };
    // A fresh task must be user initiated, never a schedule or a handoff.
    if (task.routine || task.parentId)
      return {
        error: 'Run the approved action in a new user-initiated chat.',
        code: 'approval_required',
      };
    const consumed: ActionRequest = {
      ...approved,
      status: 'consumed',
      consumedBy: {
        taskId: task.id,
        callId: input.callId,
        attemptId: task.attemptId,
        executionId: task.executionId,
      },
    };
    await store.query('UPDATE bot_action_requests SET json=$2 WHERE id=$1', [
      approved.id,
      consumed,
    ]);
    return null;
  }
  const existing = requests.find(
    (request) => same(request) && request.status === 'pending' && request.taskId === task.id,
  );
  if (existing)
    return {
      error:
        'Waiting for user review. Nothing was executed. Stop this action and ask the user to review the action card.',
      code: 'approval_required',
      approvalId: existing.id,
    };
  if (
    requests.filter((request) => request.status === 'pending' && request.expiresAt > now).length >=
    20
  )
    return {
      error: 'Review or dismiss pending actions before requesting more.',
      code: 'approval_required',
    };
  if (JSON.stringify(input.args).length > 30000)
    return {
      error: 'This action is too large to review. Reduce its scope.',
      code: 'approval_required',
    };
  const request: ActionRequest = {
    id: randomUUID(),
    botId: task.botId,
    taskId: task.id,
    attemptId: task.attemptId,
    executionId: task.executionId,
    epoch: input.epoch ?? task.desktopEpoch ?? 0,
    callId: input.callId,
    category,
    tool: input.name,
    args: input.args,
    digest,
    policyVersion: policy.version,
    toolPolicyRevision: bot.toolPolicyRevision,
    createdAt: now,
    expiresAt: now + (task.routine || task.parentId ? 30 * 60000 : 24 * 60 * 60000),
    status: 'pending',
  };
  await store.query('INSERT INTO bot_action_requests(id,bot_id,json) VALUES ($1,$2,$3)', [
    request.id,
    task.botId,
    request,
  ]);
  await store.chat(
    task.botId,
    'system',
    `Review requested for ${input.name}. Nothing was executed. Approve or deny it in the action card.`,
    { taskId: task.id },
  );
  return {
    error:
      'User review required. Nothing was executed. Stop this action and ask the user to review the action card, then send a new message to continue.',
    code: 'approval_required',
    approvalId: request.id,
  };
}

export async function decideAction(store: Store, botId: string, id: string, value: unknown) {
  const input = fields(value, ['decision']);
  if (input.decision !== 'approve' && input.decision !== 'deny')
    throw new Error('Choose approve or deny');
  return store.transaction(async () => {
    const bot = await store.bot(botId);
    const [row] = await store.query<{ json: ActionRequest }>(
      'SELECT json FROM bot_action_requests WHERE id=$1 AND bot_id=$2',
      [identifier(id), botId],
    );
    if (!row || !isRecord(row.json)) throw new Error('Action request not found');
    const request = row.json;
    if (
      request.status !== 'pending' &&
      !(request.status === 'approved' && input.decision === 'deny')
    )
      throw new Error('This action has already been reviewed');
    if (
      input.decision === 'approve' &&
      (request.expiresAt <= Date.now() ||
        request.policyVersion !== (await readActionPolicy(store, botId)).version ||
        request.toolPolicyRevision !== bot.toolPolicyRevision)
    )
      throw new Error(
        'This request expired or permissions changed. Ask the bot for a fresh action.',
      );
    const status = input.decision === 'approve' ? 'approved' : 'denied';
    const next: ActionRequest = { ...request, status };
    await store.query('UPDATE bot_action_requests SET json=$2 WHERE id=$1', [id, next]);
    await store.chat(
      botId,
      'system',
      status === 'approved'
        ? `Approved ${request.tool} once. Send a new message to continue; approval does not run or replay the action.`
        : `Denied ${request.tool}. Nothing was executed.`,
    );
    return next;
  });
}
