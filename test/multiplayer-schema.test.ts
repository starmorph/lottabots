import {installProxyFixture} from './helpers/proxy-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { testTenancy } from './helpers/model-database.ts';
import { assignCompanyMembership, revokeCompanyMembership } from '../src/tenancy/companies.ts';
import { migrateTenancy } from '../src/tenancy/schema.ts';
import { TenancyStore } from '../src/tenancy/store.ts';
import { MULTIPLAYER_TABLES } from '../src/multiplayer/schema.ts';

const policy = (visibility: string) => ({visibility});

test('company discovery and conversation reads use SELECT-only RLS without foreign writes', async t => {
  const f = await testTenancy(t);
  await installProxyFixture(f.admin,f.schema,f.role);
  const assign = (member: typeof f.a) => assignCompanyMembership(f.adminUrl,{schema:f.schema,...member,companyId:'acme',companyName:'Acme'});
  assert.equal((await f.admin.query(`SELECT count(*)::int n FROM ${f.schema}.tenant_company_memberships`)).rows[0].n,0,'generic OIDC is unassigned');
  await assign(f.a); await assign(f.b);
  const owner = await f.A.createBot({name:'Shared'},'shared');
  const other = await f.A.createBot({name:'Private'},'private');
  const foreign = await f.B.createBot({name:'Foreign'},'foreign');
  await f.A.query('INSERT INTO multiplayer_publications(bot_id,workspace_id,company_id,revision,json) VALUES($1,$2,$3,1,$4),($5,$2,$3,1,$6)',[owner.id,f.a.workspaceId,'acme',policy('company'),other.id,policy('private')]);
  const visible = await f.B.query<{bot_id:string}>('SELECT bot_id FROM multiplayer_publications');
  assert.deepEqual(visible.map(row => row.bot_id),[owner.id]);
  const mutation = await f.B.query('UPDATE multiplayer_publications SET revision=99 WHERE bot_id=$1 RETURNING bot_id',[owner.id]);
  assert.deepEqual(mutation,[]);
  await assert.rejects(f.B.query('INSERT INTO multiplayer_publications(bot_id,workspace_id,company_id,revision,json) VALUES($1,$2,$3,1,$4)',[foreign.id,f.a.workspaceId,'acme',policy('company')]),/Workspace data operation failed/);
  const now = Date.now();
  await f.A.query(`INSERT INTO multiplayer_threads(id,workspace_id,bot_id,requester_user_id,requester_workspace_id,status,created_at,updated_at,expires_at,request_id,json)
    VALUES('guest-thread',$1,$2,$3,$4,'open',$5,$5,$6,'request-guest','{}'),('owner-thread',$1,$2,$7,$1,'open',$5,$5,$6,'request-owner','{}')`,[f.a.workspaceId,owner.id,f.b.userId,f.b.workspaceId,now,now+86400000,f.a.userId]);
  await f.A.query(`INSERT INTO multiplayer_messages(id,workspace_id,thread_id,author_user_id,request_id,created_at,json)
    VALUES('guest-message',$1,'guest-thread',$2,'guest-message',$3,'{"content":"Guest visible"}'),('owner-message',$1,'owner-thread',$4,'owner-message',$3,'{"content":"Owner private"}')`,[f.a.workspaceId,f.b.userId,now,f.a.userId]);
  assert.deepEqual((await f.B.query<{id:string}>('SELECT id FROM multiplayer_threads')).map(row=>row.id),['guest-thread']);
  assert.deepEqual((await f.B.query<{id:string}>('SELECT id FROM multiplayer_messages')).map(row=>row.id),['guest-message']);
  assert.deepEqual(await f.B.query("UPDATE multiplayer_messages SET json='{}' WHERE id='guest-message' RETURNING id"),[]);
  // A guest cannot create an owner-readable message by claiming their own workspace
  // while referencing somebody else's thread/publication.
  await assert.rejects(f.B.query(`INSERT INTO multiplayer_messages(id,workspace_id,thread_id,author_user_id,request_id,created_at,json) VALUES('forged',$1,'guest-thread',$2,'forged',$3,'{}')`,[f.b.workspaceId,f.b.userId,now]),/Workspace data operation failed/);
  await assert.rejects(f.B.query(`INSERT INTO multiplayer_members(bot_id,workspace_id,user_id,user_workspace_id,access,joined_at) VALUES($1,$2,$3,$2,'chat',$4)`,[owner.id,f.b.workspaceId,f.b.userId,now]),/Workspace data operation failed/);
  const security = (await f.admin.query<{relrowsecurity:boolean;relforcerowsecurity:boolean}>(`SELECT relrowsecurity,relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=ANY($2::text[])`,[f.schema,MULTIPLAYER_TABLES])).rows;
  assert.equal(security.length,MULTIPLAYER_TABLES.length);
  assert.ok(security.every(row=>row.relrowsecurity&&row.relforcerowsecurity));
  await assert.rejects(f.B.query("UPDATE tenant_company_memberships SET active=true"),/Workspace data operation failed/);
  await f.A.query(`INSERT INTO multiplayer_members(bot_id,workspace_id,user_id,user_workspace_id,access,active,joined_at) VALUES($1,$2,$3,$4,'chat',false,$5)`,[owner.id,f.a.workspaceId,f.b.userId,f.b.workspaceId,now]);
  assert.deepEqual(await f.B.query('SELECT bot_id FROM multiplayer_publications'),[],'explicit revocation also blocks company visibility');
  assert.deepEqual(await f.B.query('SELECT id FROM multiplayer_messages'),[]);
  await f.A.query('UPDATE multiplayer_members SET active=true WHERE bot_id=$1',[owner.id]);
  await revokeCompanyMembership(f.adminUrl,{schema:f.schema,...f.b});
  assert.deepEqual(await f.B.query('SELECT bot_id FROM multiplayer_publications'),[]);
  assert.deepEqual(await f.tenancy.resolveIdentity({issuer:'https://example.test',subject:'bob'}),f.b,'personal membership survives company revocation');
  assert.equal((await f.A.query<{status:string}>("SELECT status FROM multiplayer_threads WHERE id='guest-thread'"))[0].status,'revoked');
});

test('version 17 is an explicit migration and Okta onboarding never reactivates revoked companies', async t => {
  const f = await testTenancy(t);
  await installProxyFixture(f.admin,f.schema,f.role);
  const client = new pg.Client({connectionString:f.runtimeUrl,options:`-c search_path=${f.schema},pg_catalog`});
  await client.connect(); t.after(()=>client.end());
  const onboard = async () => (await client.query<{userId:string;workspaceId:string;authorizationVersion:number}>('SELECT * FROM onboard_render_okta($1,$2)',['verified-user','Verified'])).rows[0];
  const member = await onboard();
  assert.equal((await f.admin.query(`SELECT company_id FROM ${f.schema}.tenant_company_memberships WHERE user_id=$1`,[member.userId])).rows[0].company_id,'fixture');
  await revokeCompanyMembership(f.adminUrl,{schema:f.schema,...member});
  assert.deepEqual(await onboard(),member);
  assert.equal((await f.admin.query(`SELECT active FROM ${f.schema}.tenant_company_memberships WHERE user_id=$1`,[member.userId])).rows[0].active,false);
  await f.tenancy.close();
  await f.admin.query(`UPDATE ${f.schema}.tenant_schema SET version=16`);
  await assert.rejects(TenancyStore.open(f.runtimeUrl,{schema:f.schema}),/explicit migration/);
  await migrateTenancy(f.adminUrl,{schema:f.schema,runtimeRole:f.role});
  assert.equal((await f.admin.query(`SELECT active FROM ${f.schema}.tenant_company_memberships WHERE user_id=$1`,[member.userId])).rows[0].active,false,'administrator migration preserves revocation');
  const reopened = await TenancyStore.open(f.runtimeUrl,{schema:f.schema}); t.after(()=>reopened.close());
  assert.deepEqual(await reopened.onboardOktaIdentity({issuer:'https://proxy-issuer.example',subject:'verified-user'}),member);
});
