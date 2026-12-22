import { onboardingContext, exploreOnboarding } from '../src/onboarding/service.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { testTenancy } from './helpers/model-database.ts';
import { assignCompanyMembership, revokeCompanyMembership } from '../src/tenancy/companies.ts';
import { provisionIdentity } from '../src/tenancy/admin.ts';
import { createApp } from '../src/server.ts';
import { type ThreadRow } from '../src/multiplayer/threads.ts';
import { MultiplayerService } from '../src/multiplayer/service.ts';
import { record } from '../shared/contracts/validation.ts';
import {
  DEFAULT_MULTIPLAYER_POLICY,
  type MultiplayerPolicy,
} from '../shared/contracts/multiplayer.ts';
import type { Authorization } from '../shared/contracts/entities.ts';
import type { WorkspaceApp } from '../src/runtime-types.ts';

async function fixture(t: TestContext) {
  const f = await testTenancy(t);
  const c = await provisionIdentity(f.adminUrl, {
    schema: f.schema,
    issuer: 'https://example.test',
    subject: 'charlie',
  });
  const outsider = await provisionIdentity(f.adminUrl, {
    schema: f.schema,
    issuer: 'https://example.test',
    subject: 'outsider',
  });
  for (const scope of [f.a, f.b, c]) {
    await assignCompanyMembership(f.adminUrl, {
      schema: f.schema,
      ...scope,
      companyId: 'acme',
      companyName: 'Acme',
    });
  }
  await assignCompanyMembership(f.adminUrl, {
    schema: f.schema,
    ...outsider,
    companyId: 'outside',
    companyName: 'Outside Company',
  });
  const apps = new Map<string, WorkspaceApp>();
  const service = new MultiplayerService(f.tenancy, async (scope) => {
    const existing = apps.get(scope.workspaceId);
    if (existing) return existing;
    const app = await createApp(
      {
        port: 0,
        seconds: 600,
        publicUrl: 'https://example.test',
        appUrl: 'https://example.test',
        bridgeSecret: 'b'.repeat(40),
        agentConfigured: true,
        managedReadiness: true,
        tenantScope: scope,
        routinesEnabled: false,
        agentPrewarmEnabled: false,
      },
      {
        dispatch: async () => {
          throw new Error('This test must never dispatch a Workflow');
        },
        terminate: async () => {},
        assertMembership: () => f.tenancy.assertMembership(scope),
        authorizeMultiplayerExecution: (bot, task) => service.authorizeExecution(scope, bot, task),
      },
      f.tenancy.scopedStore(scope.workspaceId),
    );
    apps.set(scope.workspaceId, app);
    return app;
  });
  const owned = await f.A.createBot(
    { name: 'Atlas', instructions: 'OWNER PRIVATE INSTRUCTIONS', enabledTools: [] },
    'shared-atlas',
  );
  const privateBot = await f.A.createBot(
    { name: 'Owner private bot', instructions: 'PRIVATE SECOND BOT' },
    'owner-private',
  );
  await f.A.chat(owned.id, 'user', 'OWNER PRIVATE HISTORY');
  const publish = async (patch: Partial<MultiplayerPolicy> = {}) => {
    const settings = await service.settings(f.a, owned.id);
    return service.policy(f.a, owned.id, {
      expectedRevision: settings.bot.policyRevision,
      policy: {
        ...DEFAULT_MULTIPLAYER_POLICY,
        visibility: 'company',
        access: 'chat',
        sharedInstructions: 'PUBLIC SHARED INSTRUCTIONS',
        ...patch,
      },
    });
  };
  await publish();
  const row = async (id: string) =>
    (await f.A.query<ThreadRow>('SELECT * FROM multiplayer_threads WHERE id=$1', [id]))[0];
  return {
    ...f,
    c,
    outsider,
    C: f.tenancy.scopedStore(c.workspaceId),
    service,
    owned,
    privateBot,
    publish,
    row,
    close: async () => {
      for (const app of apps.values()) await app.close();
    },
    taskCount: async (id: string) => (await f.A.tasks((await row(id)).execution_bot_id)).length,
    authorizer: async (scope: Authorization, id: string) =>
      f.A.transaction(async () =>
        service.authorizeExecution(scope, await f.A.bot((await row(id)).execution_bot_id)),
      ),
  };
}

test('closed chats stay idle while late messages and queued work still receive cleanup', async (t) => {
  const f = await fixture(t);
  try {
    const thread = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'settled-thread',
      prompt: 'Request',
    });
    await f.service.cancel(f.b, thread.id, { requestId: 'settled-cancel' });
    const row = await f.row(thread.id);
    const botId = row.execution_bot_id;
    assert.ok((await f.A.bot(botId)).paused);
    const halt = t.mock.method(f.service, 'haltExecution');
    await f.service.sweepWorkspace(f.a);
    assert.equal(halt.mock.callCount(), 0);
    const message = await f.A.chat(botId, 'bot', 'Late reply');
    await f.A.query(
      "UPDATE chats SET json=json || jsonb_build_object('time',$2::bigint) WHERE id=$1",
      [message.id, Number(row.updated_at) + 1000],
    );
    await f.service.sweepWorkspace(f.a);
    assert.equal((await f.row(thread.id)).json.lastMessage, 'Late reply');
    const queued = await f.A.createTask(botId, 'late', {
      requestId: 'late-work',
      authorization: f.a,
    });
    await f.service.sweepWorkspace(f.a);
    assert.equal((await f.A.task(queued.id)).status, 'cancelled');
    assert.equal(halt.mock.callCount(), 2);
  } finally {
    await f.close();
  }
});

test('guest conversations are always visible to owner without exposing owner or sibling history', async (t) => {
  const f = await fixture(t);
  try {
    const ownArtifact = await f.B.saveArtifact({
      name: 'chosen.txt',
      mime: 'text/plain',
      content: 'EXPLICIT SELECTED CONTENT',
    });
    const thread = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'create-bob',
      prompt: 'BOB GUEST REQUEST',
      artifactIds: [ownArtifact.id],
    });
    assert.equal(thread.status, 'open');
    assert.equal(thread.ownerCanView, true);
    assert.equal(thread.bot.owner.id, f.a.userId);
    assert.equal(thread.messages[0].author?.id, f.b.userId);
    const ownerView = await f.service.thread(f.a, thread.id);
    assert.equal(ownerView.ownerCanView, true);
    assert.ok(ownerView.messages.some((message) => message.content === 'BOB GUEST REQUEST'));
    assert.ok(ownerView.canManageParticipants);
    assert.doesNotMatch(JSON.stringify(thread), /OWNER PRIVATE|PRIVATE SECOND BOT/);
    const execution = await f.A.bot((await f.row(thread.id)).execution_bot_id);
    assert.equal(execution.instructions, 'PUBLIC SHARED INSTRUCTIONS');
    assert.equal(execution.multiplayerExecution?.requesterWorkspaceId, f.b.workspaceId);
    assert.deepEqual(execution.enabledTools, []);
    const sibling = await f.service.createThread(f.c, f.owned.id, {
      requestId: 'create-charlie',
      prompt: 'CHARLIE PRIVATE THREAD',
    });
    await assert.rejects(f.service.thread(f.b, sibling.id), /not available/);
    await assert.rejects(f.service.thread(f.c, thread.id), /not available/);
    await assert.rejects(f.service.thread(f.outsider, thread.id), /not available/);
    const ownerSibling = await f.service.thread(f.a, sibling.id);
    assert.ok(
      ownerSibling.messages.some((message) => message.content === 'CHARLIE PRIVATE THREAD'),
    );
    assert.doesNotMatch(
      JSON.stringify(await f.service.thread(f.b, thread.id)),
      /CHARLIE PRIVATE THREAD/,
    );
    await assert.rejects(f.B.bot(f.owned.id), /not found|Workspace data/);
  } finally {
    await f.close();
  }
});

test('requests wait for owner approval and create, approval, and message delivery remain idempotent', async (t) => {
  const f = await fixture(t);
  try {
    await f.publish({ access: 'request' });
    const input = { requestId: 'request-bob', prompt: 'Please review this request' };
    const [first, second] = await Promise.all([
      f.service.createThread(f.b, f.owned.id, input),
      f.service.createThread(f.b, f.owned.id, input),
    ]);
    assert.equal(first.id, second.id);
    assert.equal(first.status, 'pending');
    assert.equal(first.canSend, false);
    assert.equal(first.canApprove, false);
    assert.equal(await f.taskCount(first.id), 0);
    await assert.rejects(
      f.service.message(f.b, first.id, { requestId: 'too-soon', prompt: 'Start now' }),
      /not open/,
    );
    await assert.rejects(
      f.service.review(f.b, first.id, { requestId: 'self-approve', action: 'approve' }),
      /not available/,
    );
    const pendingOwner = await f.service.thread(f.a, first.id);
    assert.equal(pendingOwner.canApprove, true);
    const approved = await f.service.review(f.a, first.id, {
      requestId: 'owner-approve',
      action: 'approve',
    });
    assert.equal(approved.status, 'open');
    assert.equal(await f.taskCount(first.id), 1);
    await f.service.review(f.a, first.id, { requestId: 'owner-approve', action: 'approve' });
    assert.equal(
      await f.taskCount(first.id),
      1,
      'approval replay never queues another initial task',
    );
    assert.equal((await f.service.thread(f.b, first.id)).canSend, false);
    await assert.rejects(
      f.service.message(f.b, first.id, {
        requestId: 'unapproved-followup',
        prompt: 'Do more without approval',
      }),
      /not open/,
    );
    const message = { requestId: 'follow-up', prompt: 'Here is the next bounded question' };
    const [one, two] = await Promise.all([
      f.service.message(f.a, first.id, message),
      f.service.message(f.a, first.id, message),
    ]);
    assert.equal(one.id, two.id);
    assert.equal(await f.taskCount(first.id), 2);
    assert.equal(one.messages.filter((item) => item.content === message.prompt).length, 1);
    await assert.rejects(
      f.service.message(f.a, first.id, { ...message, prompt: 'Changed intent' }),
      /Request ID already used/,
    );
    await assert.rejects(
      f.service.createThread(f.b, f.owned.id, { ...input, prompt: 'Changed create intent' }),
      /Request ID already used/,
    );
    assert.equal(await f.taskCount(first.id), 2);
  } finally {
    await f.close();
  }
});

test('selected artifacts are immutable copies and thread file APIs reject owner and sibling files', async (t) => {
  const f = await fixture(t);
  try {
    const selected = await f.B.saveArtifact({
      name: 'selected.txt',
      mime: 'text/plain',
      content: 'SELECTED BY BOB',
    });
    const unselected = await f.B.saveArtifact({
      name: 'unselected.txt',
      content: 'UNSELECTED BY BOB',
    });
    const ownerSecret = await f.A.saveArtifact({
      name: 'secret.txt',
      content: 'OWNER SECRET',
      botId: f.privateBot.id,
    });
    const thread = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'attachments',
      prompt: 'Review selected file',
      artifactIds: [selected.id],
    });
    assert.equal(thread.artifacts.length, 1);
    const copy = thread.artifacts[0];
    assert.notEqual(copy.id, selected.id);
    assert.equal(copy.name, selected.name);
    assert.equal(
      (await f.service.artifact(f.b, thread.id, copy.id)).content.toString(),
      'SELECTED BY BOB',
    );
    assert.equal(
      (await f.service.artifact(f.a, thread.id, copy.id)).content.toString(),
      'SELECTED BY BOB',
    );
    assert.equal(thread.messages[0].artifactIds[0], copy.id);
    for (const forbidden of [unselected.id, ownerSecret.id, selected.id]) {
      await assert.rejects(
        f.service.artifact(f.b, thread.id, forbidden),
        /not available|not found/,
      );
      await assert.rejects(
        f.service.message(f.b, thread.id, {
          requestId: `attach-${forbidden}`,
          prompt: 'Smuggle an unselected file',
          artifactIds: [forbidden],
        }),
        /not available|not found/,
      );
    }
    const upload = {
      requestId: 'upload-file',
      name: 'new.txt',
      mime: 'text/plain',
      base64: Buffer.from('NEW SELECTED FILE').toString('base64'),
    };
    const first = await f.service.upload(f.b, thread.id, upload);
    const replay = await f.service.upload(f.b, thread.id, upload);
    assert.equal(first.id, replay.id);
    await assert.rejects(
      f.service.upload(f.b, thread.id, {
        ...upload,
        base64: Buffer.from('CHANGED').toString('base64'),
      }),
      /Upload ID already used/,
    );
    const sibling = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'same-person-sibling',
      prompt: 'Another separate conversation',
    });
    await assert.rejects(f.service.artifact(f.b, sibling.id, first.id), /not available/);
    await assert.rejects(
      f.service.message(f.b, sibling.id, {
        requestId: 'sibling-smuggle',
        prompt: 'Use other thread file',
        artifactIds: [first.id],
      }),
      /not available/,
    );
    const sent = await f.service.message(f.b, thread.id, {
      requestId: 'use-upload',
      prompt: 'Use my uploaded file',
      artifactIds: [first.id],
    });
    assert.ok(sent.messages.some((message) => message.artifactIds.includes(first.id)));
  } finally {
    await f.close();
  }
});

test('owner and conversation starter manage participants without delegating that permission', async (t) => {
  const f = await fixture(t);
  try {
    const thread = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'participant-thread',
      prompt: 'Original private-to-participants message',
    });
    assert.equal(thread.canManageParticipants, true);
    await assert.rejects(f.service.participant(f.c, thread.id, f.b.userId), /not available/);
    await assert.rejects(f.service.participant(f.b, thread.id, f.outsider.userId), /not available/);
    await assert.rejects(f.service.participant(f.a, thread.id, f.outsider.userId), /not available/);
    await assert.rejects(f.service.thread(f.c, thread.id), /not available/);
    await f.service.participant(f.b, thread.id, f.c.userId);
    const admitted = await f.service.thread(f.c, thread.id);
    assert.ok(
      admitted.messages.some(
        (message) => message.content === 'Original private-to-participants message',
      ),
    );
    assert.equal(admitted.canSend, true);
    assert.equal(admitted.canManageParticipants, false);
    await assert.rejects(f.service.participant(f.c, thread.id, f.c.userId, true), /not available/);
    for (const manager of [f.a, f.b]) {
      for (const protectedPerson of [f.a, f.b]) {
        await assert.rejects(
          f.service.participant(manager, thread.id, protectedPerson.userId, true),
          /requester and bot owner/,
        );
      }
    }
    await f.service.message(f.c, thread.id, {
      requestId: 'charlie-participant',
      prompt: 'I can now participate',
    });
    await assert.rejects(
      f.service.participant(f.a, thread.id, f.b.userId, true),
      /requester and bot owner/,
    );
    await f.service.participant(f.b, thread.id, f.c.userId, true);
    await assert.rejects(f.service.thread(f.c, thread.id), /not available/);
    await assert.rejects(
      f.service.message(f.c, thread.id, {
        requestId: 'removed-participant',
        prompt: 'Late message',
      }),
      /not available/,
    );
    assert.ok(
      (await f.service.thread(f.a, thread.id)).messages.some(
        (message) => message.content === 'I can now participate',
      ),
    );
    assert.equal((await f.service.thread(f.b, thread.id)).ownerCanView, true);
    await f.service.participant(f.a, thread.id, f.c.userId);
    assert.equal((await f.service.thread(f.c, thread.id)).canSend, true);
    await f.service.participant(f.a, thread.id, f.c.userId, true);
    await assert.rejects(f.service.thread(f.c, thread.id), /not available/);
  } finally {
    await f.close();
  }
});

test('starter participant management preserves bot access, expiry, and conversation guards', async (t) => {
  const f = await fixture(t);
  try {
    const thread = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'starter-guards',
      prompt: 'Only eligible coworkers can join',
    });
    await f.service.revoke(f.a, f.owned.id, f.c.userId);
    await assert.rejects(
      f.service.participant(f.b, thread.id, f.c.userId),
      /Invite this person to the bot/,
    );
    await f.A.query('UPDATE multiplayer_threads SET expires_at=$2 WHERE id=$1', [
      thread.id,
      Date.now() - 1,
    ]);
    await assert.rejects(f.service.participant(f.b, thread.id, f.c.userId), /not available/);
    await f.A.query('UPDATE multiplayer_threads SET expires_at=$2 WHERE id=$1', [
      thread.id,
      Date.now() + 60_000,
    ]);
    await f.service.cancel(f.b, thread.id, { requestId: 'close-starter-thread' });
    assert.equal((await f.service.thread(f.b, thread.id)).canManageParticipants, false);
    await assert.rejects(f.service.participant(f.b, thread.id, f.c.userId), /not available/);

    await f.publish({ access: 'request' });
    const pending = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'pending-starter-guards',
      prompt: 'Waiting for owner approval',
    });
    assert.equal(pending.canManageParticipants, false);
    await assert.rejects(f.service.participant(f.b, pending.id, f.c.userId), /not available/);
  } finally {
    await f.close();
  }
});

test('revoked grants, policies and company membership fence execution while owner retains history', async (t) => {
  const f = await fixture(t);
  try {
    const first = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'before-revoke',
      prompt: 'Preserve this history for owner',
    });
    await f.authorizer(f.a, first.id);
    await f.service.revoke(f.a, f.owned.id, f.b.userId);
    await assert.rejects(f.service.participant(f.b, first.id, f.c.userId), /not available/);
    await assert.rejects(f.service.thread(f.b, first.id), /not available/);
    await assert.rejects(f.authorizer(f.a, first.id), /not available/);
    const owner = await f.service.thread(f.a, first.id);
    assert.equal(owner.status, 'revoked');
    assert.equal(owner.canSend, false);
    assert.ok(
      owner.messages.some((message) => message.content === 'Preserve this history for owner'),
    );
    const second = await f.service.createThread(f.c, f.owned.id, {
      requestId: 'before-policy',
      prompt: 'Original policy context',
    });
    await f.authorizer(f.a, second.id);
    await f.publish({ sharedInstructions: 'CHANGED PUBLIC INSTRUCTIONS' });
    await assert.rejects(f.authorizer(f.a, second.id), /not available/);
    assert.equal((await f.service.thread(f.a, second.id)).status, 'revoked');
    const third = await f.service.createThread(f.c, f.owned.id, {
      requestId: 'before-company-revoke',
      prompt: 'Company membership required',
    });
    await revokeCompanyMembership(f.adminUrl, { schema: f.schema, ...f.c });
    await assert.rejects(f.service.thread(f.c, third.id), /not available/);
    await assert.rejects(f.authorizer(f.a, third.id), /not available/);
    assert.ok(
      (await f.service.thread(f.a, third.id)).messages.some(
        (message) => message.content === 'Company membership required',
      ),
    );
  } finally {
    await f.close();
  }
});

test('decline, cancel and expiry never start or resume work and retain owner-readable records', async (t) => {
  const f = await fixture(t);
  try {
    await f.publish({ access: 'request' });
    const declined = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'decline-me',
      prompt: 'Request that will be declined',
    });
    await f.service.review(f.a, declined.id, { requestId: 'decline-review', action: 'decline' });
    await f.service.review(f.a, declined.id, { requestId: 'decline-review', action: 'decline' });
    assert.equal(await f.taskCount(declined.id), 0);
    assert.equal((await f.service.thread(f.a, declined.id)).status, 'declined');
    await assert.rejects(
      f.service.review(f.a, declined.id, { requestId: 'late-approve', action: 'approve' }),
      /no longer waiting/,
    );
    const pending = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'cancel-pending',
      prompt: 'Request withdrawn before work',
    });
    await f.service.cancel(f.b, pending.id, { requestId: 'withdraw-pending' });
    assert.equal(await f.taskCount(pending.id), 0);
    assert.equal((await f.service.thread(f.a, pending.id)).status, 'closed');
    await f.publish({ access: 'chat' });
    const opened = await f.service.createThread(f.c, f.owned.id, {
      requestId: 'cancel-open',
      prompt: 'Close this queued request',
    });
    await f.service.cancel(f.a, opened.id, { requestId: 'close-owner' });
    await f.service.cancel(f.a, opened.id, { requestId: 'close-owner' });
    assert.equal((await f.service.thread(f.a, opened.id)).status, 'closed');
    assert.equal(await f.taskCount(opened.id), 1);
    assert.ok(
      (await f.A.tasks((await f.row(opened.id)).execution_bot_id)).every(
        (task) => !['queued', 'dispatching', 'running'].includes(task.status),
      ),
    );
    await assert.rejects(
      f.service.message(f.c, opened.id, {
        requestId: 'closed-message',
        prompt: 'Resume implicitly',
      }),
      /not open/,
    );
    const expired = await f.service.createThread(f.c, f.owned.id, {
      requestId: 'expire-open',
      prompt: 'Time-bounded conversation',
    });
    await f.A.query('UPDATE multiplayer_threads SET expires_at=$2 WHERE id=$1', [
      expired.id,
      Date.now() - 1,
    ]);
    await assert.rejects(f.authorizer(f.a, expired.id), /not available/);
    await assert.rejects(
      f.service.message(f.c, expired.id, { requestId: 'expired-message', prompt: 'Late message' }),
      /not open/,
    );
    const retained = await f.service.thread(f.a, expired.id);
    assert.equal(retained.status, 'expired');
    assert.equal(retained.canSend, false);
    assert.ok(retained.messages.some((message) => message.content === 'Time-bounded conversation'));
  } finally {
    await f.close();
  }
});

test('archiving hides a conversation for that viewer only and keeps it readable', async (t) => {
  const f = await fixture(t);
  try {
    const thread = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'archive-me',
      prompt: 'Slack-style request to archive',
    });
    const before = await f.row(thread.id);
    const listed = async (scope: Authorization) =>
      (await f.service.state(scope)).threads.find((item) => item.id === thread.id);
    assert.equal((await listed(f.a))?.archived, false);

    const owner = await f.service.setArchived(f.a, thread.id, { archived: true });
    assert.equal(owner.archived, true);
    assert.equal((await listed(f.a))?.archived, true);
    // The requester's view is independent of the owner's archive.
    assert.equal((await listed(f.b))?.archived, false);
    assert.equal((await f.service.thread(f.b, thread.id)).archived, false);
    // Archived conversations stay readable and keep their place in recency order.
    const archivedView = await f.service.thread(f.a, thread.id);
    assert.equal(archivedView.archived, true);
    assert.ok(archivedView.messages.some((m) => m.content === 'Slack-style request to archive'));
    const after = await f.row(thread.id);
    assert.equal(after.updated_at, before.updated_at);
    assert.equal(after.json.lastMessage, before.json.lastMessage);

    assert.equal((await f.service.setArchived(f.b, thread.id, { archived: true })).archived, true);
    assert.deepEqual(Object.keys((await f.row(thread.id)).json.archivedBy ?? {}).sort(), [
      f.a.userId,
      f.b.userId,
    ].sort());
    // Repeating a request is idempotent and unarchiving clears only the caller's flag.
    await f.service.setArchived(f.a, thread.id, { archived: true });
    assert.equal((await f.service.setArchived(f.a, thread.id, { archived: false })).archived, false);
    assert.equal((await listed(f.a))?.archived, false);
    assert.equal((await listed(f.b))?.archived, true);
    assert.deepEqual(Object.keys((await f.row(thread.id)).json.archivedBy ?? {}), [f.b.userId]);

    for (const value of [{}, { archived: 'true' }, { archived: 1 }, null, []])
      await assert.rejects(
        f.service.setArchived(f.a, thread.id, value),
        /archived must be true or false/,
      );
    await assert.rejects(f.service.setArchived(f.c, thread.id, { archived: true }), /not available/);
    await assert.rejects(
      f.service.setArchived(f.outsider, thread.id, { archived: true }),
      /not available/,
    );
    await assert.rejects(f.service.setArchived(f.a, 'missing', { archived: true }), /not available/);
    assert.deepEqual(Object.keys((await f.row(thread.id)).json.archivedBy ?? {}), [f.b.userId]);
  } finally {
    await f.close();
  }
});

async function sourceBot(f: Awaited<ReturnType<typeof fixture>>) {
  const source = await f.B.createBot(
    { name: 'Scout', instructions: 'PRIVATE SOURCE INSTRUCTIONS' },
    'requesting-scout',
  );
  const settings = await f.service.settings(f.b, source.id);
  await f.service.policy(f.b, source.id, {
    expectedRevision: settings.bot.policyRevision,
    policy: { ...settings.policy, outgoing: 'selected', allowedBotIds: [f.owned.id] },
  });
  await f.publish({ access: 'chat', incoming: true });
  return source;
}

test('sender outgoing revocation fences approved recipient work and result delivery', async (t) => {
  const f = await fixture(t);
  try {
    const source = await sourceBot(f);
    const thread = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'source-request',
      sourceBotId: source.id,
      prompt: 'Explicit cross-bot request',
    });
    assert.equal(
      thread.status,
      'pending',
      'bot requests require recipient approval even for chat-access bots',
    );
    await f.service.review(f.a, thread.id, { requestId: 'source-approve', action: 'approve' });
    await f.authorizer(f.a, thread.id);
    const execution = await f.A.bot((await f.row(thread.id)).execution_bot_id);
    const task = (await f.A.tasks(execution.id))[0];
    await f.A.transaction(() => f.service.authorizeExecution(f.a, execution, task));
    const settings = await f.service.settings(f.b, source.id);
    await f.service.policy(f.b, source.id, {
      expectedRevision: settings.bot.policyRevision,
      policy: { ...settings.policy, outgoing: 'off', allowedBotIds: [] },
    });
    await assert.rejects(
      f.A.transaction(() => f.service.authorizeExecution(f.a, execution, task)),
      /not available|not allowed/,
    );
    await f.A.saveTask({
      ...task,
      status: 'completed',
      result: 'Must not deliver after sender revoke',
      finishedAt: Date.now(),
    });
    await assert.rejects(f.service.deliverResults(f.a), /not available|not allowed/);
    assert.ok(!(await f.B.chats(source.id)).some((chat) => chat.kind === 'handoff-result'));
    await f.service.sweepWorkspace(f.a);
    assert.equal((await f.service.thread(f.a, thread.id)).status, 'revoked');
  } finally {
    await f.close();
  }
});

test('removing a participant fences their queued task while retaining requester work', async (t) => {
  const f = await fixture(t);
  try {
    const thread = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'participant-execution',
      prompt: 'Requester work remains authorized',
    });
    await f.service.participant(f.a, thread.id, f.c.userId);
    const withMessage = await f.service.message(f.c, thread.id, {
      requestId: 'participant-command',
      prompt: 'Participant work must stop after removal',
    });
    const taskID = withMessage.messages.find(
      (message) => message.author?.id === f.c.userId,
    )?.taskId;
    assert.ok(taskID);
    const task = await f.A.task(taskID),
      execution = await f.A.bot((await f.row(thread.id)).execution_bot_id);
    await f.A.transaction(() => f.service.authorizeExecution(f.a, execution, task));
    await f.service.participant(f.a, thread.id, f.c.userId, true);
    await assert.rejects(
      f.A.transaction(() => f.service.authorizeExecution(f.a, execution, task)),
      /not available/,
    );
    const requesterTask = (await f.A.tasks(execution.id)).find(
      (candidate) => candidate.id !== task.id,
    );
    assert.ok(requesterTask);
    await f.A.transaction(() => f.service.authorizeExecution(f.a, execution, requesterTask));
  } finally {
    await f.close();
  }
});

test('execution rereads participant authority after waiting for the policy lock', async (t) => {
  const f = await fixture(t);
  try {
    const thread = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'lock-race-thread',
      prompt: 'Requester message',
    });
    await f.service.participant(f.a, thread.id, f.c.userId);
    const withMessage = await f.service.message(f.c, thread.id, {
      requestId: 'lock-race-message',
      prompt: 'Participant message',
    });
    const taskID = withMessage.messages.find(
      (message) => message.author?.id === f.c.userId,
    )?.taskId;
    assert.ok(taskID);
    const task = await f.A.task(taskID),
      execution = await f.A.bot((await f.row(thread.id)).execution_bot_id);
    // The ordinary tenant connection serializes its transactions. An independent
    // administrator transaction models a concurrent authorized membership change.
    await f.admin.query('BEGIN');
    await f.admin.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `multiplayer-bot:${f.owned.id}`,
    ]);
    const checking = f.A.transaction(() => f.service.authorizeExecution(f.a, execution, task));
    const rejected = assert.rejects(checking, /not available/);
    let committed = false;
    try {
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const result = await f.admin.query<{ waiting: boolean }>(
          "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event='advisory') AS waiting",
          [f.role],
        );
        if (result.rows[0].waiting) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(waiting, 'command authorization reached the held policy lock');
      await f.admin.query(
        `UPDATE ${f.schema}.multiplayer_threads SET participant_workspace_ids='{}',json=jsonb_set(json,'{participants}','[]') WHERE id=$1`,
        [thread.id],
      );
      await f.admin.query('COMMIT');
      committed = true;
    } finally {
      if (!committed) await f.admin.query('ROLLBACK');
    }
    await rejected;
  } finally {
    await f.close();
  }
});

test('model request stays an owner-review draft then delivers one bounded durable result', async (t) => {
  const f = await fixture(t);
  try {
    const source = await sourceBot(f);
    const parent = await f.B.createTask(source.id, 'Ask Atlas for a report', {
      authorization: f.b,
    });
    const selected = await f.B.saveArtifact({
      name: 'selected-input.txt',
      mime: 'text/plain',
      content: 'INPUT APPROVED BY OWNER',
      botId: source.id,
      taskId: parent.id,
    });
    const result = record(
      await f.service.executeTool(f.b, {
        taskId: parent.id,
        botId: source.id,
        callId: 'draft-call',
        name: 'request_bot_help',
        args: {
          publicationId: f.owned.id,
          prompt: 'EXACT APPROVABLE REQUEST',
          artifactIds: [selected.id],
        },
      }),
    );
    assert.equal(result.status, 'draft');
    assert.ok(typeof result.requestId === 'string');
    const draft = await f.service.thread(f.b, result.requestId);
    assert.equal(draft.status, 'draft');
    assert.equal(draft.canApprove, true);
    assert.equal(draft.canCancel, true);
    assert.equal(draft.messages[0].content, 'EXACT APPROVABLE REQUEST');
    assert.deepEqual(draft.messages[0].artifactIds, [selected.id]);
    assert.equal(
      (await f.service.artifact(f.b, draft.id, selected.id)).content.toString(),
      'INPUT APPROVED BY OWNER',
    );
    await assert.rejects(f.service.thread(f.a, draft.id), /not available/);
    assert.ok(!(await f.service.state(f.a)).threads.some((thread) => thread.id === draft.id));
    const review = { requestId: 'send-draft', action: 'send' };
    const [sent, replay] = await Promise.all([
      f.service.review(f.b, draft.id, review),
      f.service.review(f.b, draft.id, review),
    ]);
    assert.equal(sent.id, replay.id);
    assert.equal(sent.status, 'pending');
    assert.equal(await f.taskCount(sent.id), 0);
    assert.equal((await f.service.thread(f.b, draft.id)).id, sent.id);
    const senderInbox = await f.service.state(f.b);
    assert.ok(!senderInbox.threads.some((thread) => thread.id === draft.id));
    assert.equal(senderInbox.threads.filter((thread) => thread.id === sent.id).length, 1);
    assert.equal(
      (await f.service.thread(f.a, sent.id)).messages[0].content,
      'EXACT APPROVABLE REQUEST',
    );
    const approved = await f.service.review(f.a, sent.id, {
      requestId: 'recipient-review',
      action: 'approve',
    });
    assert.equal(await f.taskCount(approved.id), 1);
    assert.equal((await f.service.thread(f.b, approved.id)).canSend, false);
    await assert.rejects(
      f.service.message(f.b, approved.id, {
        requestId: 'bypass-review',
        prompt: 'Unreviewed additional request',
      }),
      /not open/,
    );
    const execution = await f.A.bot((await f.row(approved.id)).execution_bot_id);
    const task = (await f.A.tasks(execution.id))[0];
    await f.A.saveTask({
      ...task,
      status: 'completed',
      result: 'APPROVED BOUNDED RESULT',
      finishedAt: Date.now(),
    });
    await f.A.saveArtifact({
      name: 'shared-result.txt',
      mime: 'text/plain',
      content: 'EXPLICIT RESULT BYTES',
      botId: execution.id,
      taskId: task.id,
    });
    await f.A.saveArtifact({
      name: 'unrelated-secret.txt',
      content: 'OWNER PRIVATE UNSELECTED RESULT',
      botId: f.privateBot.id,
    });
    await f.service.deliverResults(f.a);
    // Simulate losing the recipient-side delivery acknowledgement after the sender
    // committed its message/receipt, then recreate the service against durable state.
    const delivered = await f.row(sent.id);
    await f.A.query('UPDATE multiplayer_threads SET json=$2 WHERE id=$1', [
      sent.id,
      { ...delivered.json, deliveredTaskIds: [] },
    ]);
    const replacement = new MultiplayerService(f.tenancy, (scope) => f.service.workspace(scope));
    await replacement.deliverResults(f.a);
    await replacement.deliverResults(f.a);
    const chats = (await f.B.chats(source.id)).filter((chat) => chat.kind === 'handoff-result');
    assert.equal(chats.length, 1);
    assert.match(chats[0].content, /APPROVED BOUNDED RESULT/);
    assert.doesNotMatch(chats[0].content, /OWNER PRIVATE/);
    assert.equal(chats[0].taskId, parent.id);
    assert.equal(chats[0].artifactIds?.length, 1);
    const artifactID = chats[0].artifactIds?.[0];
    assert.ok(artifactID);
    assert.equal(
      (await f.B.artifact(artifactID, true)).content.toString(),
      'EXPLICIT RESULT BYTES',
    );
    assert.equal(
      (
        await f.B.query('SELECT id FROM multiplayer_receipts WHERE id=$1', [
          `result:${sent.id}:${task.id}`,
        ])
      ).length,
      1,
    );
    const checked = record(
      await f.service.executeTool(f.b, {
        taskId: parent.id,
        botId: source.id,
        callId: 'check-call',
        name: 'check_bot_request',
        args: { requestId: draft.id },
      }),
    );
    assert.equal(checked.status, 'sent');
    assert.ok(Array.isArray(checked.results) && checked.results.length === 1);
  } finally {
    await f.close();
  }
});

test('draft composer edits and uploads send only the selected immutable content', async (t) => {
  const f = await fixture(t);
  try {
    const source = await sourceBot(f);
    const parent = await f.B.createTask(source.id, 'Prepare a request', { authorization: f.b });
    const prepared = await f.B.saveArtifact({
      name: 'prepared.txt',
      content: 'PREPARED CONTENT',
      botId: source.id,
    });
    const unselected = await f.B.saveArtifact({
      name: 'unselected.txt',
      content: 'UNSELECTED SECRET',
      botId: source.id,
    });
    const unknown = await f.B.saveArtifact({
      name: 'other.txt',
      content: 'UNPREPARED PRIVATE FILE',
      botId: source.id,
    });
    const result = record(
      await f.service.executeTool(f.b, {
        taskId: parent.id,
        botId: source.id,
        callId: 'composer-draft',
        name: 'request_bot_help',
        args: {
          publicationId: f.owned.id,
          prompt: 'Original prepared message',
          artifactIds: [prepared.id, unselected.id],
        },
      }),
    );
    assert.ok(typeof result.requestId === 'string');
    const id = result.requestId;
    const upload = {
      requestId: 'composer-upload',
      name: 'new-file.txt',
      mime: 'text/plain',
      base64: Buffer.from('NEW EXPLICIT UPLOAD').toString('base64'),
    };
    await assert.rejects(f.service.upload(f.c, id, upload), /not available/);
    const file = await f.service.upload(f.b, id, upload);
    assert.equal((await f.service.upload(f.b, id, upload)).id, file.id);
    await assert.rejects(
      f.service.upload(f.b, id, { ...upload, base64: Buffer.from('changed').toString('base64') }),
      /Upload ID already used/,
    );
    assert.equal(
      (await f.service.artifact(f.b, id, file.id)).content.toString(),
      'NEW EXPLICIT UPLOAD',
    );
    await assert.rejects(f.service.artifact(f.a, id, file.id), /not available/);
    await assert.rejects(f.service.artifact(f.c, id, file.id), /not available/);
    const loaded = await f.service.thread(f.b, id);
    assert.equal(loaded.title, 'Request to Atlas');
    assert.deepEqual(loaded.messages[0].artifactIds, [prepared.id, unselected.id]);
    assert.ok(loaded.artifacts.some((artifact) => artifact.id === file.id));
    const review = {
      requestId: 'composer-send',
      action: 'send',
      prompt: 'Edited by the source owner',
      artifactIds: [prepared.id, file.id],
    };
    await assert.rejects(
      f.service.review(f.b, id, { ...review, prompt: ' ' }),
      /Request must contain/,
    );
    await assert.rejects(
      f.service.review(f.b, id, { ...review, prompt: 'x'.repeat(8001) }),
      /Request must contain/,
    );
    await assert.rejects(
      f.service.review(f.b, id, { ...review, artifactIds: [unknown.id] }),
      /not available/,
    );
    await assert.rejects(
      f.service.review(f.b, id, {
        ...review,
        artifactIds: Array.from({ length: 9 }, (_, i) => `file-${i}`),
      }),
      /up to 8/,
    );
    assert.equal((await f.service.thread(f.b, id)).canCancel, true);
    const sent = await f.service.review(f.b, id, review);
    assert.equal(sent.status, 'pending');
    assert.equal(await f.taskCount(sent.id), 0);
    const received = await f.service.thread(f.a, sent.id);
    assert.equal(received.messages[0].content, review.prompt);
    assert.deepEqual(received.artifacts.map((artifact) => artifact.name).sort(), [
      'new-file.txt',
      'prepared.txt',
    ]);
    assert.doesNotMatch(
      JSON.stringify(received),
      /UNSELECTED|UNPREPARED|Original prepared message/,
    );
    assert.equal((await f.service.review(f.b, id, review)).id, sent.id);
    assert.equal(
      (await f.service.review(f.b, id, { requestId: 'compatible-finish', action: 'send' })).id,
      sent.id,
    );
    await assert.rejects(
      f.service.review(f.b, id, { ...review, prompt: 'Change after sending' }),
      /cannot change/,
    );
    await assert.rejects(
      f.service.review(f.b, id, { ...review, artifactIds: [prepared.id] }),
      /cannot change/,
    );
    await assert.rejects(
      f.service.upload(f.b, id, { ...upload, requestId: 'late-upload' }),
      /no longer accepts attachments/,
    );
    assert.deepEqual(
      (await f.service.state(f.a)).threads.map((thread) => thread.id),
      [sent.id],
    );
    assert.equal(await f.taskCount(sent.id), 0);
  } finally {
    await f.close();
  }
});

test('an unconfirmed send survives acknowledgement failure without duplicate requests or execution', async (t) => {
  const f = await fixture(t);
  try {
    const source = await sourceBot(f);
    const parent = await f.B.createTask(source.id, 'Prepare a bounded request', {
      authorization: f.b,
    });
    const prepared = record(
      await f.service.executeTool(f.b, {
        taskId: parent.id,
        botId: source.id,
        callId: 'unconfirmed-draft',
        name: 'request_bot_help',
        args: { publicationId: f.owned.id, prompt: 'REVIEWED REQUEST' },
      }),
    );
    assert.ok(typeof prepared.requestId === 'string');
    const draftId = prepared.requestId;
    // Fail the sender acknowledgement after the recipient transaction commits.
    // The real database rollback must preserve the durable sending reservation.
    await f.admin.query(
      `CREATE FUNCTION ${f.schema}.reject_send_acknowledgement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test sender acknowledgement unavailable'; END $$`,
    );
    await f.admin.query(
      `CREATE TRIGGER reject_send_acknowledgement BEFORE UPDATE ON ${f.schema}.multiplayer_receipts FOR EACH ROW WHEN (NEW.json->>'sentThreadId' IS NOT NULL) EXECUTE FUNCTION ${f.schema}.reject_send_acknowledgement()`,
    );
    const review = {
      requestId: 'explicit-send',
      action: 'send',
      prompt: 'EDITED BEFORE SENDING',
      artifactIds: [],
    };
    await assert.rejects(f.service.review(f.b, draftId, review), /Workspace data operation failed/);
    const ownerInbox = await f.service.state(f.a);
    assert.equal(ownerInbox.threads.length, 1);
    const sent = ownerInbox.threads[0];
    assert.equal(sent.status, 'pending');
    assert.equal(await f.taskCount(sent.id), 0);
    const uncertain = await f.service.thread(f.b, draftId);
    assert.equal(uncertain.status, 'draft');
    assert.equal(uncertain.canApprove, true);
    assert.equal(uncertain.canCancel, false);
    assert.equal(uncertain.messages[0].content, review.prompt);
    await assert.rejects(
      f.service.review(f.b, draftId, { ...review, prompt: 'Changed after uncertain send' }),
      /cannot change/,
    );
    await assert.rejects(
      f.service.review(f.b, draftId, { ...review, artifactIds: ['another-file'] }),
      /cannot change/,
    );
    await assert.rejects(
      f.service.upload(f.b, draftId, {
        requestId: 'uncertain-upload',
        name: 'late.txt',
        mime: 'text/plain',
        base64: 'YQ==',
      }),
      /no longer accepts attachments/,
    );
    await assert.rejects(
      f.service.review(f.b, draftId, { requestId: 'discard-uncertain', action: 'decline' }),
      /already approved for sending/,
    );
    await assert.rejects(f.service.thread(f.c, draftId), /not available/);
    await assert.rejects(f.service.review(f.c, draftId, review), /not available/);
    // A replacement process sees the same reservation. Only another explicit send
    // attempts confirmation, and even a second lost acknowledgement creates no work.
    const replacement = new MultiplayerService(f.tenancy, (scope) => f.service.workspace(scope));
    const recovered = (await replacement.state(f.b)).threads.find(
      (thread) => thread.id === draftId,
    );
    assert.ok(recovered?.canApprove && !recovered.canCancel);
    await assert.rejects(
      replacement.review(f.b, draftId, review),
      /Workspace data operation failed/,
    );
    assert.deepEqual(
      (await replacement.state(f.a)).threads.map((thread) => thread.id),
      [sent.id],
    );
    assert.equal(await f.taskCount(sent.id), 0);
    await f.admin.query(
      `DROP TRIGGER reject_send_acknowledgement ON ${f.schema}.multiplayer_receipts`,
    );
    const readThread = replacement.thread.bind(replacement);
    let confirmedDuringRead = false;
    const racingRead = t.mock.method(
      replacement,
      'thread',
      async (scope: Authorization, id: string) => {
        if (id === draftId && scope.workspaceId === f.b.workspaceId && !confirmedDuringRead) {
          confirmedDuringRead = true;
          // Another explicit send finishes after the inbox selected its drafts.
          const confirmed = await replacement.review(f.b, draftId, review);
          assert.equal(confirmed.id, sent.id);
          assert.equal(confirmed.status, 'pending');
        }
        return readThread(scope, id);
      },
    );
    const senderInbox = await replacement.state(f.b);
    racingRead.mock.restore();
    assert.equal(confirmedDuringRead, true);
    assert.deepEqual(
      senderInbox.threads.map((thread) => thread.id),
      [sent.id],
    );
    assert.equal((await replacement.thread(f.b, draftId)).id, sent.id);
    assert.deepEqual(
      (await replacement.state(f.b)).threads.map((thread) => thread.id),
      [sent.id],
    );
    assert.equal(await f.taskCount(sent.id), 0);
  } finally {
    await f.close();
  }
});

test('owner retains read-only guest history and selected files after company membership ends', async (t) => {
  const f = await fixture(t);
  try {
    const selected = await f.B.saveArtifact({
      name: 'retained.txt',
      mime: 'text/plain',
      content: 'OWNER MAY ALWAYS SEE THIS SELECTED FILE',
    });
    const guest = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'owner-archive-thread',
      prompt: 'OWNER MAY ALWAYS SEE THIS GUEST MESSAGE',
      artifactIds: [selected.id],
    });
    const file = guest.artifacts[0];
    assert.ok(file);
    await revokeCompanyMembership(f.adminUrl, { schema: f.schema, ...f.a });
    const state = await f.service.state(f.a);
    assert.equal(state.enabled, true);
    assert.equal(state.company, null);
    assert.equal(state.currentUser?.id, f.a.userId);
    assert.match(state.reason ?? '', /existing guest conversations/);
    assert.deepEqual(state.joinedBots, []);
    assert.deepEqual(state.invitations, []);
    assert.ok(
      state.ownedBots.some(
        (bot) => bot.id === f.owned.id && bot.owner.id === f.a.userId && bot.access === 'owner',
      ),
    );
    const summary = state.threads.find((thread) => thread.id === guest.id);
    assert.ok(summary);
    for (const key of ['canApprove', 'canSend', 'canCancel', 'canManageParticipants'] as const)
      assert.equal(summary[key], false);
    const retained = await f.service.thread(f.a, guest.id);
    assert.ok(
      retained.messages.some(
        (message) => message.content === 'OWNER MAY ALWAYS SEE THIS GUEST MESSAGE',
      ),
    );
    assert.equal(retained.ownerCanView, true);
    assert.equal(
      (await f.service.artifact(f.a, guest.id, file.id)).content.toString(),
      'OWNER MAY ALWAYS SEE THIS SELECTED FILE',
    );
    await assert.rejects(f.service.thread(f.b, guest.id), /not available/);
    await assert.rejects(f.service.directory(f.a), /not available/);
    await assert.rejects(f.service.settings(f.a, f.owned.id), /not available/);
    await assert.rejects(
      f.service.message(f.a, guest.id, {
        requestId: 'archived-message',
        prompt: 'Cannot execute from archive',
      }),
      /not available|not open/,
    );
    await assert.rejects(f.authorizer(f.a, guest.id), /not available/);
  } finally {
    await f.close();
  }
});

test('company directory exploration completes without a chat and reconciles previous visits once', async (t) => {
  const f = await fixture(t);
  try {
    const guide = await f.B.createBot(
      { name: 'Directory guide', templateId: 'onboarding' },
      'directory-guide',
    );
    const initial = await onboardingContext(f.B, guide.id, f.b);
    assert.equal(initial?.steps.find((s) => s.id === 'company-chat')?.status, 'not_started');
    const opened = await exploreOnboarding(f.B, guide.id, { stepId: 'company-chat' }, f.b);
    const completed = opened.steps.find((s) => s.id === 'company-chat');
    assert.equal(completed?.status, 'completed');
    assert.equal(completed?.evidence?.kind, 'directory_visit');
    assert.equal(completed?.evidence?.threadId, undefined);
    assert.equal(
      opened.completedCount,
      0,
      'directory exploration does not invent a completed basic',
    );
    assert.equal((await f.service.state(f.b)).threads.length, 0);
    await exploreOnboarding(f.B, guide.id, { stepId: 'company-chat' }, f.b);
    await onboardingContext(f.B, guide.id, f.b);
    const notices = (await f.B.chats(guide.id)).filter((c) => c.id.startsWith('onboarding:'));
    assert.equal(notices.length, 1);
    assert.match(notices[0].content, /explored company bots/);
    assert.doesNotMatch(notices[0].content, /had a shared bot conversation/);

    const old = await f.B.createBot(
      { name: 'Previous directory visit', templateId: 'onboarding' },
      'old-directory-guide',
    );
    assert.ok(old.onboarding);
    const at = Date.now();
    await f.B.saveBot({
      ...old,
      onboarding: { ...old.onboarding, explored: { 'company-chat': at } },
    });
    const reconciled = await onboardingContext(f.B, old.id, f.b);
    assert.equal(reconciled?.steps.find((s) => s.id === 'company-chat')?.status, 'completed');
    assert.deepEqual(reconciled?.steps.find((s) => s.id === 'company-chat')?.evidence, {
      kind: 'directory_visit',
      at,
    });
    assert.equal((await f.B.chats(old.id)).filter((c) => c.id.startsWith('onboarding:')).length, 1);
  } finally {
    await f.close();
  }
});

test('shared onboarding evidence records successful replies and participant additions for the actual actor only', async (t) => {
  const f = await fixture(t);
  try {
    const guestGuide = await f.B.createBot(
      { name: 'Guest guide', templateId: 'onboarding' },
      'guest-guide',
    );
    const ownerGuide = await f.A.createBot(
      { name: 'Owner guide', templateId: 'onboarding' },
      'owner-guide',
    );
    const thread = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'onboarding-evidence',
      prompt: 'A selected shared question',
    });
    const executionId = (await f.row(thread.id)).execution_bot_id;
    const initial = (await f.A.tasks(executionId))[0];
    assert.ok(initial);
    assert.equal((await f.row(thread.id)).json.onboardingFacts, undefined);
    await f.A.saveTask({ ...initial, status: 'running' });
    await f.A.finishTask(initial.id, 'completed', 'A successful shared reply');
    const guestProgress = await onboardingContext(f.B, guestGuide.id, f.b);
    assert.equal(
      guestProgress?.steps.find((step) => step.id === 'company-chat')?.status,
      'completed',
    );
    assert.equal(
      (await onboardingContext(f.A, ownerGuide.id, f.a))?.steps.find(
        (step) => step.id === 'company-chat',
      )?.status,
      'not_started',
    );
    const first = (await f.row(thread.id)).json.onboardingFacts?.replies;
    assert.equal(first?.length, 1);
    assert.equal(first?.[0]?.userId, f.b.userId);
    assert.equal(first?.[0]?.workspaceId, f.b.workspaceId);
    assert.equal(first?.[0]?.taskId, initial.id);
    assert.doesNotMatch(JSON.stringify(first), /selected shared question|successful shared reply/);
    await f.A.finishTask(initial.id, 'completed', 'A retry cannot change the recorded result');
    assert.deepEqual((await f.row(thread.id)).json.onboardingFacts?.replies, first);

    await f.service.participant(f.b, thread.id, f.c.userId);
    assert.equal(
      (await onboardingContext(f.B, guestGuide.id, f.b))?.steps.find(
        (step) => step.id === 'participants',
      )?.status,
      'completed',
    );
    assert.equal(
      (await onboardingContext(f.A, ownerGuide.id, f.a))?.steps.find(
        (step) => step.id === 'participants',
      )?.status,
      'not_started',
    );
    const added = (await f.row(thread.id)).json.onboardingFacts?.participantAdds;
    assert.deepEqual(
      added?.map(({ userId, workspaceId }) => ({ userId, workspaceId })),
      [{ userId: f.b.userId, workspaceId: f.b.workspaceId }],
    );
    await f.service.participant(f.b, thread.id, f.c.userId);
    assert.deepEqual((await f.row(thread.id)).json.onboardingFacts?.participantAdds, added);
    await f.service.message(f.a, thread.id, {
      requestId: 'owner-evidence',
      prompt: 'Owner follow-up',
    });
    const ownerTask = (await f.A.tasks(executionId)).find((task) => task.id !== initial.id);
    assert.ok(ownerTask);
    await f.A.saveTask({ ...ownerTask, status: 'running' });
    await f.A.finishTask(ownerTask.id, 'completed', 'Owner reply');
    assert.deepEqual(
      new Set((await f.row(thread.id)).json.onboardingFacts?.replies?.map((fact) => fact.userId)),
      new Set([f.a.userId, f.b.userId]),
    );

    const unsuccessful = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'onboarding-failed',
      prompt: 'This attempt fails',
    });
    const failedTask = (await f.A.tasks((await f.row(unsuccessful.id)).execution_bot_id))[0];
    assert.ok(failedTask);
    await f.A.saveTask({ ...failedTask, status: 'running' });
    await f.A.finishTask(failedTask.id, 'failed', 'No model reply');
    assert.equal((await f.row(unsuccessful.id)).json.onboardingFacts, undefined);
    await f.publish({ visibility: 'private' });
    const revoked = await onboardingContext(f.B, guestGuide.id, f.b);
    const retained = revoked?.steps.find((step) => step.id === 'company-chat');
    assert.equal(retained?.status, 'completed');
    assert.equal(retained?.evidence?.threadId, undefined);
    assert.ok(!JSON.stringify(revoked).includes('successful shared reply'));
    const freshGuide = await f.B.createBot(
      { name: 'New guide', templateId: 'onboarding' },
      'revoked-guide',
    );
    assert.equal(
      (await onboardingContext(f.B, freshGuide.id, f.b))?.steps.find(
        (step) => step.id === 'company-chat',
      )?.status,
      'not_started',
    );
  } finally {
    await f.close();
  }
});

test('onboarding uses durable verified result receipts across multiple turns without an HTTP refresh', async (t) => {
  const f = await fixture(t);
  try {
    const source = await sourceBot(f);
    const guide = await f.B.createBot(
      { name: 'Collaboration guide', templateId: 'onboarding' },
      'collab-guide',
    );
    const thread = await f.service.createThread(f.b, f.owned.id, {
      requestId: 'collab-progress',
      sourceBotId: source.id,
      prompt: 'Selected question',
    });
    await f.service.review(f.a, thread.id, { requestId: 'collab-approve', action: 'approve' });
    const execution = (await f.row(thread.id)).execution_bot_id;
    const first = (await f.A.tasks(execution))[0];
    await f.A.saveTask({ ...first, status: 'running' });
    await f.A.finishTask(first.id, 'completed', 'First result');
    assert.equal(
      (await onboardingContext(f.B, guide.id, f.b))?.steps.find(
        (step) => step.id === 'bot-collaboration',
      )?.status,
      'not_started',
    );
    await f.service.deliverResults(f.a);
    // Seed a second trusted actor/task pair at the storage seam to cover retaining only
    // the latest per-actor fact. This does not authorize follow-up sends in the product.
    const second = await f.A.createTask(execution, 'Second approved fixture turn', {
      authorization: f.a,
    });
    await f.A.query(
      'INSERT INTO multiplayer_messages(id,workspace_id,thread_id,author_user_id,request_id,task_id,created_at,json) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [
        `second-${second.id}`,
        f.a.workspaceId,
        thread.id,
        f.b.userId,
        'second-progress',
        second.id,
        Date.now(),
        {},
      ],
    );
    await f.A.saveTask({ ...second, status: 'running' });
    await f.A.finishTask(second.id, 'completed', 'Second result');
    assert.equal(
      (await onboardingContext(f.B, guide.id, f.b))?.steps.find(
        (step) => step.id === 'bot-collaboration',
      )?.status,
      'completed',
      'a previously delivered verified result remains valid while a later delivery is pending',
    );
    await f.service.deliverResults(f.a);
    const snapshot = await onboardingContext(f.B, guide.id, f.b);
    assert.equal(
      snapshot?.steps.find((step) => step.id === 'bot-collaboration')?.status,
      'completed',
    );
    assert.equal(snapshot?.steps.find((step) => step.id === 'company-chat')?.status, 'not_started');
    assert.ok(!JSON.stringify(snapshot).includes('Second result'));
  } finally {
    await f.close();
  }
});
