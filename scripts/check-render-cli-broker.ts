// Explicit operator smoke test: creates two short-lived sandboxes in the supplied
// workspace. Writes a sanitized receipt before mutations; never retries commands.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { Render } from '@renderinc/sdk';
import { CredentialClient } from '../src/credentials/client.ts';
import { prepareWorkspace, executeSkill } from '../src/skills/runner.ts';
import { isRecord } from '../shared/contracts/validation.ts';

const [ownerId, receiptPath] = process.argv.slice(2);
if (!/^tea-[a-z0-9]{20}$/.test(ownerId ?? '') || !receiptPath || !process.env.RENDER_API_KEY)
  throw new Error(
    'Provide the user-selected workspace ID, a new receipt path, and a host Render key',
  );
const token = process.env.RENDER_API_KEY;
const client = new CredentialClient({ workspaceId: ownerId });
const sdk = new Render({ token, ownerId, useLocalDev: false }).sandboxes;
const runId = randomUUID();
type Group = { name: string; id?: string; deleted?: boolean };
type Sandbox = { groupId: string; id: string; status: string };
const receipt = {
  ownerId,
  runId,
  startedAt: new Date().toISOString(),
  groups: [] as Group[],
  sandboxes: [] as Sandbox[],
  checks: [] as { name: string; passed: boolean }[],
  diagnostics: [] as { check: string; exitCode: unknown; stdout: string; stderr: string }[],
  errors: [] as string[],
};
await writeFile(receiptPath, JSON.stringify(receipt, null, 2), { flag: 'wx', mode: 0o600 });
const save = () => writeFile(receiptPath, JSON.stringify(receipt, null, 2), { mode: 0o600 });
function changeProbe(id: string, change: Parameters<CredentialClient['change']>[2]) {
  const group = receipt.groups.find((entry) => entry.id === id);
  if (!group) throw new Error('Unrecorded probe group');
  return client.change(id, group.name, change, async () => {
    if (group.id !== id || group.deleted || client.ownerId !== receipt.ownerId)
      throw new Error('Probe group no longer belongs to this run');
  });
}
const check = async (name: string, passed: boolean, result?: Record<string, unknown>) => {
  receipt.checks.push({ name, passed });
  if (!passed && result)
    receipt.diagnostics.push({
      check: name,
      exitCode: result.exitCode,
      stdout: typeof result.stdout === 'string' ? result.stdout.slice(0, 1500) : '',
      stderr: typeof result.stderr === 'string' ? result.stderr.slice(0, 1500) : '',
    });
  await save();
  console.log(JSON.stringify({ check: name, passed }));
  if (!passed) process.exitCode = 1;
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const command = async (sandboxId: string, source: string) => {
  const result = await executeSkill({
    sandboxes: sdk,
    callId: randomUUID(),
    payload: {
      sandboxId,
      skills: [],
      attachments: [],
      operation: { name: 'run_command', args: { command: source } },
    },
  });
  if (JSON.stringify(result).includes(token))
    throw new Error('Credential appeared in guest result');
  if (!isRecord(result.outputCapture) || result.outputCapture.complete !== true)
    throw new Error('Command capture was incomplete; outcome is not verification evidence');
  return result;
};
const authorizationDenied = (result: Record<string, unknown>) =>
  typeof result.exitCode === 'number' &&
  result.exitCode !== 0 &&
  // The CLI maps HTTP 401/403 to these user-facing messages.
  /unauthorized|forbidden|\b40[13]\b|your token is expired; run `render login` to get a new one|you are not allowed to take this action/i.test(
    String(result.stdout) + String(result.stderr),
  );
try {
  // A private group must never become the workspace default as a side effect.
  const existing = await client.groups();
  const defaultGroup = existing.find((group) => group.isDefault);
  if (!defaultGroup) throw new Error('Selected workspace requires an existing empty default group');
  await client.assertEmptyGroup(defaultGroup.id);
  for (const label of ['connected', 'unconnected']) {
    const group: Group = { name: `render-cli-check-${runId}-${label}` };
    receipt.groups.push(group);
    await save();
    const created = await client.createGroup(group.name);
    group.id = created.id;
    await save();
    if (created.isDefault) throw new Error('Unexpected default group');
    if (label === 'connected')
      await changeProbe(created.id, {
        action: 'create',
        config: {
          id: 'render-cli-read-probe',
          domain: 'api.render.com',
          enabled: true,
          methods: ['GET'],
          paths: [`/v1/owners/${ownerId}`],
          injection: { type: 'header', name: 'Authorization', template: 'Bearer ${SECRET}' },
        },
        value: token,
      });
    // No host environment, images or snapshots are sent to these guests.
    const sandbox = await sdk.create({
      sandboxGroupId: created.id,
      plan: '1c-2g',
      timeoutSeconds: 900,
      idleTimeoutSeconds: 600,
      networkPolicy: { type: 'allow-all' },
    });
    receipt.sandboxes.push({ groupId: created.id, id: sandbox.id, status: sandbox.status });
    await save();
    console.log(JSON.stringify({ sandboxId: sandbox.id, label }));
    await sdk.waitUntilRunning(sandbox.id, { timeoutMs: 120_000 });
    await prepareWorkspace(sdk, sandbox.id, []);
  }
  const connected = receipt.sandboxes[0],
    unconnected = receipt.sandboxes[1];
  const read = `RENDER_WORKSPACE=${ownerId} render workspace current`;
  const allowed = await command(connected.id, read);
  let owner: unknown;
  try {
    owner = JSON.parse(String(allowed.stdout));
  } catch {
    owner = null;
  }
  await check(
    'CLI authenticates via broker and returns selected workspace',
    allowed.exitCode === 0 && isRecord(owner) && owner.id === ownerId,
    allowed,
  );
  const excluded = await command(connected.id, 'render workspaces');
  await check('Unmatched API path receives no credential', authorizationDenied(excluded), excluded);
  const isolated = await command(unconnected.id, read);
  await check(
    'Second bot cannot inherit the first bot credential',
    authorizationDenied(isolated),
    isolated,
  );
  const config = await command(
    connected.id,
    'env; if test -f /home/bot/.render/cli.yaml; then cat /home/bot/.render/cli.yaml; fi',
  );
  await check(
    'Guest environment and CLI config contain no real key',
    config.exitCode === 0 && !String(config.stdout).includes('RENDER_API_KEY='),
  );
  await changeProbe(connected.groupId, { action: 'delete', key: 'render-cli-read-probe' });
  const revoked = await command(connected.id, read);
  await check(
    'Credential revocation denies a fresh CLI read',
    authorizationDenied(revoked),
    revoked,
  );
} catch {
  receipt.errors.push('Smoke verification did not complete; no uncertain operation was retried.');
  process.exitCode = 1;
}
async function cleanup() {
  // Reconcile by the pre-recorded unique group names after uncertain creates.
  try {
    const groups = await client.groups();
    for (const group of receipt.groups) {
      const matches = groups.filter((candidate) => candidate.name === group.name);
      if (!group.id && matches.length === 1) group.id = matches[0].id;
      if (!group.id) continue;
      const inventory = await sdk.list({ sandboxGroupId: group.id, limit: 100 });
      for (const { sandbox } of inventory)
        if (!receipt.sandboxes.some((s) => s.id === sandbox.id))
          receipt.sandboxes.push({ id: sandbox.id, groupId: group.id, status: sandbox.status });
    }
  } catch {
    receipt.errors.push('Cleanup inventory is unconfirmed');
  }
  await save();
  for (const sandbox of receipt.sandboxes) {
    try {
      const before = await sdk.get(sandbox.id);
      if (before.status !== 'terminated') await sdk.terminate(sandbox.id);
      const deadline = Date.now() + 60_000;
      do {
        sandbox.status = (await sdk.get(sandbox.id)).status;
        if (sandbox.status === 'terminated') break;
        await pause(2000);
      } while (Date.now() < deadline);
      if (sandbox.status !== 'terminated') throw new Error('Unconfirmed');
    } catch {
      receipt.errors.push('Termination unconfirmed: ' + sandbox.id);
    }
    await save();
  }
  for (const group of receipt.groups) {
    if (!group.id) continue;
    try {
      for (const credential of await client.credentials(group.id, group.name))
        await changeProbe(group.id, { action: 'delete', key: credential.id });
      if (receipt.sandboxes.some((s) => s.groupId === group.id && s.status !== 'terminated'))
        continue;
      const response = await fetch(`https://api.render.com/v1/sandbox-groups/${group.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(20_000),
        redirect: 'error',
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('Unconfirmed');
      group.deleted = !(await client.groups()).some((g) => g.id === group.id);
      if (!group.deleted) throw new Error('Unconfirmed');
    } catch {
      receipt.errors.push('Group cleanup unconfirmed: ' + group.id);
    }
    await save();
  }
  if (receipt.errors.length) process.exitCode = 1;
  console.log(
    JSON.stringify({
      receipt: receiptPath,
      checks: receipt.checks,
      sandboxes: receipt.sandboxes,
      errors: receipt.errors,
    }),
  );
}

await cleanup();
