import { randomUUID } from 'node:crypto';
import type { Authorization } from '../../shared/contracts/entities.ts';
import type { MultiplayerArtifact, MultiplayerThread } from '../../shared/contracts/multiplayer.ts';
import type { RuntimeDeps } from '../runtime-types.ts';
import type { MultiplayerService } from './service.ts';
import { boundedText, denied, identifiers, identifierValue, MultiplayerError } from './policy.ts';
import { digest } from './threads.ts';
import { record } from '../../shared/contracts/validation.ts';
import { parseUpload } from './uploads.ts';

export type Draft = {
  kind: 'draft';
  id: string;
  status: 'draft' | 'sending' | 'closed';
  botId: string;
  sourceBotId: string;
  sourceTaskId: string;
  prompt: string;
  artifactIds: string[];
  uploadedArtifactIds?: string[];
  createdAt: number;
  expiresAt: number;
  digest: string;
  sentThreadId?: string;
};
export async function draftThread(
  service: MultiplayerService,
  scope: Authorization,
  draft: Draft,
): Promise<MultiplayerThread> {
  const actor = await service.identity(scope),
    p = await service.publication(scope, draft.botId),
    source = await service.store(scope).bot(draft.sourceBotId);
  const artifacts = [];
  // Draft attachment reads stay in the sender's scope until explicit approval copies them.
  for (const id of new Set([...draft.artifactIds, ...(draft.uploadedArtifactIds ?? [])])) {
    const a = await service.store(scope).artifact(id);
    artifacts.push({
      id: a.id,
      name: a.name,
      mime: a.mime,
      size: a.bytes,
      url: `/api/multiplayer/threads/${encodeURIComponent(draft.id)}/artifacts/${encodeURIComponent(a.id)}`,
    });
  }
  return {
    id: draft.id,
    bot: await service.dto(scope, p),
    title: `Request to ${p.json.profile.name}`,
    requester: actor.user,
    participants: [],
    sourceBot: { id: source.id, name: source.name },
    status:
      draft.status === 'closed' ? 'closed' : draft.expiresAt <= Date.now() ? 'expired' : 'draft',
    createdAt: draft.createdAt,
    updatedAt: draft.createdAt,
    expiresAt: draft.expiresAt,
    lastMessage: draft.prompt.slice(0, 180),
    ownerCanView: true,
    canApprove: ['draft', 'sending'].includes(draft.status) && draft.expiresAt > Date.now(),
    canSend: false,
    canCancel: draft.status === 'draft',
    canManageParticipants: false,
    archived: false,
    messages: [
      {
        id: `message-${draft.id}`,
        kind: 'user',
        content: draft.prompt,
        createdAt: draft.createdAt,
        author: actor.user,
        artifactIds: draft.artifactIds,
      },
    ],
    artifacts,
    tasks: [],
  };
}
export async function modelTool(
  service: MultiplayerService,
  scope: Authorization,
  context: Parameters<NonNullable<RuntimeDeps['multiplayerTools']>['execute']>[0],
): Promise<unknown> {
  const store = service.store(scope);
  await service.identity(scope);
  if (context.name === 'find_company_bots') {
    const { bots } = await service.directory(
      scope,
      boundedText(context.args.query, 'Search', 100, true),
    );
    const source = await service.ensureOwned(scope, context.botId);
    return {
      bots: bots.filter(
        (bot) =>
          bot.acceptsBotRequests &&
          bot.id !== context.botId &&
          source.json.outgoing !== 'off' &&
          (source.json.outgoing !== 'own' || bot.owner.id === scope.userId) &&
          (source.json.outgoing !== 'selected' || source.json.allowedBotIds.includes(bot.id)),
      ),
      notice:
        'Prepared messages stay private until your owner chooses Send. The recipient bot owner can view sent messages.',
    };
  }
  if (context.name === 'check_bot_request') {
    const id = identifierValue(context.args.requestId);
    const [row] = await store.query<{ json: Draft }>(
      "SELECT json FROM multiplayer_receipts WHERE id=$1 AND json->>'kind'='draft'",
      [id],
    );
    if (!row || row.json.sourceBotId !== context.botId) denied();
    const results = row.json.sentThreadId
      ? await store.query<{ json: unknown }>(
          "SELECT json FROM multiplayer_receipts WHERE id LIKE $1 ORDER BY (json->>'createdAt')::bigint DESC NULLS LAST,id LIMIT 3",
          [`result:${row.json.sentThreadId}:%`],
        )
      : [];
    return {
      requestId: id,
      status: row.json.sentThreadId ? 'sent' : row.json.status,
      threadId: row.json.sentThreadId,
      results: results.map((row) => {
        const result = record(row.json);
        return {
          threadId: result.threadId,
          taskId: result.taskId,
          status: result.status,
          result: (typeof result.result === 'string' ? result.result : '').slice(0, 12000),
          artifactIds: identifiers(result.artifactIds, 8),
        };
      }),
      notice:
        'Showing up to three recent results, with at most 12,000 characters each. Full replies remain in the shared conversation.',
    };
  }
  if (context.name !== 'request_bot_help')
    throw new MultiplayerError('Unknown collaboration tool.');
  const botId = identifierValue(context.args.publicationId),
    prompt = boundedText(context.args.prompt, 'Request', 8000),
    artifactIds = identifiers(context.args.artifactIds, 8),
    p = await service.publication(scope, botId);
  await service.ensureOwned(scope, context.botId);
  await service.sourcePolicy(scope, context.botId, p);
  if ((await service.access(scope, p)) === 'none') denied();
  const parent = await store.task(context.taskId);
  if (parent.botId !== context.botId || parent.deletedAt) denied();
  for (const id of artifactIds) {
    const artifact = await store.artifact(id);
    if (artifact.botId && (await store.bot(artifact.botId)).multiplayerExecution) denied();
  }
  const [count] = await store.query<{ count: string }>(
    "SELECT count(*) FROM multiplayer_receipts WHERE json->>'kind'='draft' AND json->>'sourceTaskId'=$1",
    [context.taskId],
  );
  if (Number(count.count) >= 8)
    throw new MultiplayerError('This task has reached its eight company request limit.');
  const now = Date.now(),
    id = `draft-${randomUUID()}`;
  const draft: Draft = {
    kind: 'draft',
    id,
    status: 'draft',
    botId,
    sourceBotId: context.botId,
    sourceTaskId: context.taskId,
    prompt,
    artifactIds,
    createdAt: now,
    expiresAt: now + 86400000,
    digest: digest({
      botId,
      prompt,
      artifactIds,
      sourceBotId: context.botId,
      sourceTaskId: context.taskId,
    }),
  };
  await store.query('INSERT INTO multiplayer_receipts(id,workspace_id,json) VALUES($1,$2,$3)', [
    id,
    scope.workspaceId,
    draft,
  ]);
  return {
    requestId: id,
    status: 'draft',
    message: `A message is prepared for ${p.json.profile.name}. Your owner can edit it and choose Send in that bot's conversation. Nothing has been sent to the other bot.`,
  };
}
export async function reviewDraft(
  service: MultiplayerService,
  scope: Authorization,
  id: string,
  value: unknown,
): Promise<MultiplayerThread> {
  const input = record(value);
  identifierValue(input.requestId);
  if (input.action === 'decline') return cancelDraft(service, scope, id, value);
  if (input.action !== 'send') throw new MultiplayerError('Review this draft and choose Send.');
  const store = service.store(scope);
  const draft = await store.transaction(async () => {
    await service.identity(scope);
    const [row] = await store.query<{ json: Draft }>(
      "SELECT json FROM multiplayer_receipts WHERE id=$1 AND json->>'kind'='draft' FOR UPDATE",
      [id],
    );
    if (!row) denied();
    const prompt =
      input.prompt === undefined ? row.json.prompt : boundedText(input.prompt, 'Request', 8000);
    const artifactIds =
      input.artifactIds === undefined ? row.json.artifactIds : identifiers(input.artifactIds, 8);
    if (row.json.sentThreadId || row.json.status === 'sending') {
      if (prompt !== row.json.prompt || digest(artifactIds) !== digest(row.json.artifactIds))
        throw new MultiplayerError(
          'This request is already being sent. Its message and attachments cannot change.',
          409,
        );
      return row.json;
    }
    if (!['draft', 'sending'].includes(row.json.status) || row.json.expiresAt <= Date.now())
      throw new MultiplayerError('This draft is no longer available.', 409);
    const available = new Set([...row.json.artifactIds, ...(row.json.uploadedArtifactIds ?? [])]);
    if (artifactIds.some((artifactId) => !available.has(artifactId))) denied();
    const sending: Draft = {
      ...row.json,
      prompt,
      artifactIds,
      status: 'sending',
      digest: digest({
        botId: row.json.botId,
        prompt,
        artifactIds,
        sourceBotId: row.json.sourceBotId,
        sourceTaskId: row.json.sourceTaskId,
      }),
    };
    await store.query('UPDATE multiplayer_receipts SET json=$2 WHERE id=$1', [id, sending]);
    return sending;
  });
  if (draft.sentThreadId) return service.thread(scope, draft.sentThreadId);
  if (!['draft', 'sending'].includes(draft.status) || draft.expiresAt <= Date.now())
    throw new MultiplayerError('This draft is no longer available.', 409);
  const result = await service.createReviewedThread(
    scope,
    draft.botId,
    {
      requestId: draft.id,
      prompt: draft.prompt,
      artifactIds: draft.artifactIds,
      sourceBotId: draft.sourceBotId,
    },
    { sourceTaskId: draft.sourceTaskId, sourceDraftId: draft.id },
  );
  await store.transaction(async () => {
    await service.identity(scope);
    await store.query('UPDATE multiplayer_receipts SET json=$2 WHERE id=$1', [
      id,
      { ...draft, sentThreadId: result.id },
    ]);
  });
  return result;
}
export async function uploadDraft(
  service: MultiplayerService,
  scope: Authorization,
  id: string,
  value: unknown,
): Promise<MultiplayerArtifact> {
  const { requestId, name, mime, base64, content } = parseUpload(value);
  const store = service.store(scope);
  return store.transaction(async () => {
    await service.identity(scope);
    const [row] = await store.query<{ json: Draft }>(
      "SELECT json FROM multiplayer_receipts WHERE id=$1 AND json->>'kind'='draft' FOR UPDATE",
      [id],
    );
    if (!row) denied();
    if (row.json.sentThreadId || row.json.status !== 'draft' || row.json.expiresAt <= Date.now())
      throw new MultiplayerError('This request no longer accepts attachments.', 409);
    const publication = await service.publication(scope, row.json.botId);
    await service.sourcePolicy(scope, row.json.sourceBotId, publication);
    if ((await service.access(scope, publication)) === 'none') denied();
    const key = `upload:${id}:${scope.userId}:${requestId}`,
      hash = digest({ name, mime, base64 });
    const [prior] = await store.query<{ json: { digest: string; artifactId: string } }>(
      'SELECT json FROM multiplayer_receipts WHERE id=$1',
      [key],
    );
    if (prior) {
      if (prior.json.digest !== hash) throw new MultiplayerError('Upload ID already used.', 409);
      return service.artifactDto(id, await store.artifact(prior.json.artifactId));
    }
    const uploaded = row.json.uploadedArtifactIds ?? [];
    if (uploaded.length >= 8)
      throw new MultiplayerError('This draft has reached its eight upload limit.');
    const artifact = await store.saveArtifact({ name, mime, content, botId: row.json.sourceBotId });
    await store.query('INSERT INTO multiplayer_receipts(id,workspace_id,json) VALUES($1,$2,$3)', [
      key,
      scope.workspaceId,
      { digest: hash, artifactId: artifact.id },
    ]);
    await store.query('UPDATE multiplayer_receipts SET json=$2 WHERE id=$1', [
      id,
      { ...row.json, uploadedArtifactIds: [...uploaded, artifact.id] },
    ]);
    return service.artifactDto(id, artifact);
  });
}
export async function cancelDraft(
  service: MultiplayerService,
  scope: Authorization,
  id: string,
  value: unknown,
): Promise<MultiplayerThread> {
  identifierValue(record(value).requestId);
  const store = service.store(scope);
  await store.transaction(async () => {
    await service.identity(scope);
    const [row] = await store.query<{ json: Draft }>(
      "SELECT json FROM multiplayer_receipts WHERE id=$1 AND json->>'kind'='draft' FOR UPDATE",
      [id],
    );
    if (!row) denied();
    if (row.json.sentThreadId || row.json.status === 'sending')
      throw new MultiplayerError(
        'This draft was already approved for sending. Close its shared conversation instead.',
        409,
      );
    await store.query('UPDATE multiplayer_receipts SET json=$2 WHERE id=$1', [
      id,
      { ...row.json, status: 'closed' },
    ]);
  });
  return service.thread(scope, id);
}
