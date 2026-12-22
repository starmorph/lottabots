import { Store } from '../../src/store.ts';
import { createApp } from '../../src/server.ts';
import { listen } from '../../src/hosted.ts';
import { Session } from '../../src/session.ts';
const url = process.env.TEST_DATABASE_URL;
const schema = process.env.TEST_SCHEMA;
if (!url || !schema) throw new Error('Disposable test database required');
const store = await Store.open(url, { schema });
const cleaned: string[] = [];
const app = await createApp({
  port: 0, seconds: 600, publicUrl: 'https://cold.example', appUrl: 'https://cold.example',
  bridgeSecret: 'fixture-bridge-secret'.repeat(3), password: 'fixture-password-long',
  agentConfigured: true, managedReadiness: true,
}, { dispatch: async () => 'fixture-workflow', terminate: async id => { cleaned.push(id); } }, store);
await app.lab.reconcile();
app.activate();
const port = await listen(app.server, 0, '127.0.0.1');
if (process.env.TEST_CREATE_TASK === 'true') {
  const task = await app.lab.submit('scout', 'Uncertain command');
  await app.lab.pump('scout');
  const saved = await store.task(task.id);
  const identity = { attemptId: saved.attemptId, executionId: 'crash-worker' };
  await app.lab.claimRun(task.id, { ...identity, durable: true });
  await app.lab.taskRecovery(task.id, { ...identity, phase: 'begin', key: 'tool:0:0', input: { action: 'external-write' } });
  const session = app.lab.wrap(new Session(600));
  Object.assign(session, { botId: 'scout', status: 'ready', workspaceReady: true, sandboxId: 'sandbox-crash-fixture', workspaceClaimed: true });
  app.lab.sessions.set(session.id, session);app.lab.latest.set('scout', session.id);
  await store.saveDesktop(session);
  process.send?.({ port, taskId: task.id, identity, cleaned });
} else {
  process.send?.({ port, cleaned, state: await app.lab.state() });
}
process.on('SIGTERM', () => {
  void app.close().then(() => store.close()).then(() => process.exit(0), () => process.exit(1));
});
