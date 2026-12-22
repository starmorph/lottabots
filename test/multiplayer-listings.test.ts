import test from 'node:test';
import assert from 'node:assert/strict';
import { testTenancy } from './helpers/model-database.ts';
import { assignCompanyMembership } from '../src/tenancy/companies.ts';
import { MultiplayerService } from '../src/multiplayer/service.ts';
import { defaultPolicy } from '../src/multiplayer/policy.ts';

test('sidebar reads stay bounded and read-only as bots are added, and refresh changed profiles and grants', async (t) => {
  const f = await testTenancy(t);
  for (const scope of [f.a, f.b])
    await assignCompanyMembership(f.adminUrl, {
      schema: f.schema,
      ...scope,
      companyId: 'acme',
      companyName: 'Acme',
    });
  const service = new MultiplayerService(f.tenancy, async () => {
    throw new Error('unexpected execution');
  });
  const bot = await f.A.createBot(
    { name: 'Owner bot', instructions: 'OWNER PRIVATE INSTRUCTIONS' },
    'owner',
  );
  await service.state(f.a);
  const query = t.mock.method(f.tenancy, 'query');
  async function stableRead() {
    query.mock.resetCalls();
    const state = await service.state(f.a);
    for (const call of query.mock.calls)
      assert.doesNotMatch(call.arguments[1], /\b(INSERT|UPDATE|DELETE)\b/i);
    assert.doesNotMatch(JSON.stringify(state), /OWNER PRIVATE/);
    return { count: query.mock.callCount(), state };
  }
  const before = await stableRead();
  for (let i = 0; i < 5; i++) await f.A.createBot({ name: 'Extra ' + i }, 'extra-' + i);
  await service.state(f.a);
  const after = await stableRead();
  assert.ok(before.count > 0);
  assert.equal(after.count, before.count);
  assert.equal(after.state.ownedBots.length, before.state.ownedBots.length + 5);
  await f.A.saveBot({ ...(await f.A.bot(bot.id)), name: 'New name' });
  const updated = (await service.state(f.a)).ownedBots.find((b) => b.id === bot.id);
  assert.equal(updated?.name, 'New name');
  assert.ok(updated);
  await service.policy(f.a, bot.id, {
    expectedRevision: updated.policyRevision,
    policy: { ...defaultPolicy(), visibility: 'invited', access: 'chat' },
  });
  const invite = await service.invite(f.a, bot.id, {
    userId: f.b.userId,
    access: 'chat',
    requestId: 'invite',
  });
  assert.equal((await service.state(f.b)).invitations[0].bot.access, 'none');
  await service.respond(f.b, invite.id, 'accept');
  assert.equal((await service.state(f.b)).joinedBots[0].access, 'chat');
  await service.revoke(f.a, bot.id, f.b.userId);
  assert.deepEqual((await service.state(f.b)).joinedBots, []);
});
