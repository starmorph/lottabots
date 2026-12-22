import test from 'node:test';
import assert from 'node:assert/strict';
import { testTenancy } from './helpers/model-database.ts';
import { assignCompanyMembership, revokeCompanyMembership } from '../src/tenancy/companies.ts';
import { MultiplayerAccess } from '../src/multiplayer/access.ts';
import { defaultPolicy } from '../src/multiplayer/policy.ts';

async function fixture(t: import('node:test').TestContext) {
  const f = await testTenancy(t);
  for (const scope of [f.a,f.b]) await assignCompanyMembership(f.adminUrl,{schema:f.schema,...scope,companyId:'acme',companyName:'Acme'});
  const access = new MultiplayerAccess(f.tenancy);
  const bot = await f.A.createBot({name:'Owner bot',instructions:'OWNER PRIVATE INSTRUCTIONS'},'owner');
  const settings = await access.settings(f.a,bot.id);
  return {...f,access,bot,settings};
}

test('private defaults, accepted invitations, company discovery and revocation stay owner-controlled', async t => {
  const f = await fixture(t);
  assert.equal(f.settings.policy.visibility,'private');
  assert.equal(f.settings.policy.sharedInstructions,'');
  assert.equal(f.settings.policy.outgoing,'off');
  assert.deepEqual((await f.access.directory(f.b)).bots,[]);
  assert.deepEqual((await f.access.directory(f.b,'',f.a.userId)).bots,[]);
  await assert.rejects(f.access.settings(f.b,f.bot.id));
  let settings = await f.access.policy(f.a,f.bot.id,{expectedRevision:f.settings.bot.policyRevision,policy:{...defaultPolicy(),visibility:'invited',access:'chat',incoming:true}});
  assert.deepEqual((await f.access.directory(f.b)).bots,[]);
  const invite = await f.access.invite(f.a,f.bot.id,{userId:f.b.userId,access:'chat',requestId:'invite-1'});
  assert.equal(invite.invitee.id,f.b.userId);
  assert.equal((await f.access.invite(f.a,f.bot.id,{userId:f.b.userId,access:'chat',requestId:'invite-1'})).id,invite.id);
  await assert.rejects(f.access.invite(f.a,f.bot.id,{userId:f.b.userId,access:'request',requestId:'invite-1'}),/Request ID/);
  assert.deepEqual((await f.access.directory(f.b)).bots,[],'an invitation alone does not grant access');
  const accepted = await f.access.respond(f.b,invite.id,'accept');
  assert.equal(accepted.status,'accepted');
  assert.equal(accepted.bot.access,'chat');
  assert.equal((await f.access.respond(f.b,invite.id,'accept')).status,'accepted');
  assert.equal((await f.access.directory(f.b,'Owner')).bots[0].owner.id,f.a.userId);
  assert.equal((await f.access.directory(f.b,'',f.a.userId)).bots[0].id,f.bot.id);
  assert.deepEqual((await f.access.directory(f.b,'',f.b.userId)).bots,[],'owner filtering excludes other coworkers’ bots');
  assert.deepEqual((await f.access.directory(f.b,'', 'unknown-person')).bots,[]);
  await assert.rejects(f.access.respond(f.a,invite.id,'accept'));
  await assert.rejects(f.access.policy(f.b,f.bot.id,{expectedRevision:settings.bot.policyRevision,policy:{...defaultPolicy(),visibility:'company'}}));
  await f.access.revoke(f.a,f.bot.id,f.b.userId);
  assert.deepEqual((await f.access.directory(f.b,'',f.a.userId)).bots,[],'a people profile cannot restore revoked bot access');
  assert.deepEqual((await f.access.directory(f.b)).bots,[]);
  await assert.rejects(f.access.join(f.b,f.bot.id));
  const reinvite = await f.access.invite(f.a,f.bot.id,{userId:f.b.userId,access:'chat',requestId:'invite-2'});
  assert.equal((await f.access.respond(f.b,reinvite.id,'accept')).bot.access,'chat','an explicit fresh invite restores access');
  // Withdrawing a separate invitation must not unexpectedly revoke an accepted member.
  const spare = await f.access.invite(f.a,f.bot.id,{userId:f.b.userId,access:'request',requestId:'spare'});
  await f.access.revokeInvitation(f.a,spare.id);
  assert.equal((await f.access.directory(f.b)).bots[0].access,'chat');
  await f.access.revokeInvitation(f.a,spare.id);
  settings = await f.access.policy(f.a,f.bot.id,{expectedRevision:settings.bot.policyRevision,policy:{...settings.policy,visibility:'company'}});
  assert.equal((await f.access.join(f.b,f.bot.id)).joined,true);
  await f.access.revoke(f.b,f.bot.id,f.b.userId,true);
  assert.equal((await f.access.directory(f.b)).bots[0].joined,false);
  assert.equal((await f.access.join(f.b,f.bot.id)).joined,true,'leaving does not impose an owner revocation');
  const same = await f.access.policy(f.a,f.bot.id,{expectedRevision:settings.bot.policyRevision,policy:settings.policy});
  assert.equal(same.bot.policyRevision,settings.bot.policyRevision,'no-op save preserves active policy revision');
});

test('outgoing authority excludes private configuration and follows policy, deletion and company fences', async t => {
  const f = await fixture(t);
  const configured = await f.access.policy(f.a,f.bot.id,{expectedRevision:f.settings.bot.policyRevision,policy:{...defaultPolicy(),outgoing:'selected',allowedBotIds:['approved-bot'],sharedInstructions:'SHARED ONLY'}});
  const [authority] = await f.B.query<{outgoing:string;allowed_bot_ids:string[];revision:number}>('SELECT * FROM multiplayer_outgoing WHERE bot_id=$1',[f.bot.id]);
  assert.equal(authority.outgoing,'selected');
  assert.deepEqual(authority.allowed_bot_ids,['approved-bot']);
  assert.equal(authority.revision,configured.bot.policyRevision);
  assert.doesNotMatch(JSON.stringify(authority),/PRIVATE|SHARED ONLY|sharedInstructions/);
  assert.deepEqual(await f.B.query("UPDATE multiplayer_outgoing SET outgoing='company' WHERE bot_id=$1 RETURNING bot_id",[f.bot.id]),[]);
  await f.A.saveBot({...await f.A.bot(f.bot.id),deletingAt:Date.now()});
  const [deleted] = await f.B.query<{outgoing:string;revision:number}>('SELECT * FROM multiplayer_outgoing WHERE bot_id=$1',[f.bot.id]);
  assert.equal(deleted.outgoing,'off');
  assert.ok(deleted.revision>authority.revision);
  const other = await f.A.createBot({name:'Move company'},'move');
  const initial=await f.access.settings(f.a,other.id);
  await f.access.policy(f.a,other.id,{expectedRevision:initial.bot.policyRevision,policy:{...defaultPolicy(),visibility:'company',outgoing:'company'}});
  await assignCompanyMembership(f.adminUrl,{schema:f.schema,...f.a,companyId:'other-company',companyName:'Other company'});
  assert.deepEqual((await f.access.directory(f.b,'',f.a.userId)).bots,[],'owner filtering cannot discover another company');
  assert.deepEqual((await f.access.directory(f.b)).bots,[]);
  const moved=await f.access.settings(f.a,other.id);
  assert.equal(moved.bot.company.id,'other-company');
  assert.equal(moved.policy.visibility,'private');
  assert.equal(moved.policy.outgoing,'off');
  assert.deepEqual(await f.B.query('SELECT * FROM multiplayer_outgoing WHERE bot_id=$1',[other.id]),[]);
  await revokeCompanyMembership(f.adminUrl,{schema:f.schema,...f.a});
  await assert.rejects(f.access.settings(f.a,other.id));
});

test('personal owner can read archived bot identity after company revocation without restoring guest access', async t => {
  const f = await fixture(t);
  await f.access.policy(f.a,f.bot.id,{expectedRevision:f.settings.bot.policyRevision,policy:{...defaultPolicy(),visibility:'company'}});
  const publication=await f.access.publication(f.a,f.bot.id);
  await revokeCompanyMembership(f.adminUrl,{schema:f.schema,...f.a});
  const archived=await f.access.dto(f.a,publication);
  assert.equal(archived.owner.id,f.a.userId);
  assert.equal(archived.access,'owner');
  assert.equal(archived.acceptsBotRequests,false);
  assert.equal(archived.company.id,'acme');
  await assert.rejects(f.access.ownerArchiveBot(f.b,publication));
  await assert.rejects(f.access.directory(f.a));
  assert.deepEqual((await f.access.directory(f.b)).bots,[]);
});
