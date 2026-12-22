import type { ComputerAction as NativeAction } from 'openai/resources/responses/responses';
import { readFile, writeFile } from 'node:fs/promises';
import { record } from '../shared/contracts/validation.ts';
import { sandboxClient } from '../src/render.ts';
import { sandboxSourceConfig, resolveSandboxSource } from '../src/sandbox-source.ts';
import { desktopActions } from '../src/providers/computer.ts';
import { prepareWorkspace } from '../src/skills/runner.ts';

const receiptPath = process.argv[2];
if (!receiptPath) throw new Error('Provide a snapshot receipt path');
const raw = record(JSON.parse(await readFile(receiptPath, 'utf8')) as unknown);
if (
  typeof raw.ownerId !== 'string' ||
  typeof raw.snapshotId !== 'string' ||
  typeof raw.sandboxGroupId !== 'string' ||
  typeof raw.plan !== 'string' ||
  (raw.checks != null && !Array.isArray(raw.checks))
)
  throw new Error('Invalid snapshot receipt');
const checks: unknown[] = raw.checks ?? [];
const receipt = {
  ...raw,
  ownerId: raw.ownerId,
  snapshotId: raw.snapshotId,
  sandboxGroupId: raw.sandboxGroupId,
  plan: raw.plan,
  checks,
};
if (receipt.ownerId !== process.env.RENDER_WORKSPACE_ID)
  throw new Error('Receipt belongs to another workspace');
const client = sandboxClient(),
  config = sandboxSourceConfig({
    ...process.env,
    SANDBOX_SNAPSHOT_ID: receipt.snapshotId,
    SANDBOX_GROUP_ID: receipt.sandboxGroupId,
    SANDBOX_PLAN: receipt.plan,
  });
const selected = await resolveSandboxSource(client, config);
const save = () => writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
const check: {
  startedAt: string;
  status: string;
  sandboxId?: string;
  runningMs?: number;
  workspaceReadyMs?: number;
  desktopReadyMs?: number;
  navigationPassed?: boolean;
  terminated?: boolean;
} = { startedAt: new Date().toISOString(), status: 'creating' };
receipt.checks.push(check);
await save();
let sandbox: Awaited<ReturnType<typeof client.create>> | undefined;
async function exec(command: string) {
  const stream = await client.exec(sandbox!.id, command);
  let exit,
    output = '';
  for await (const event of stream) {
    if (event.type === 'exit') exit = event.exit_code;
    else output = (output + event.data).slice(-4000);
  }
  if (exit !== 0) throw new Error(`Smoke command failed (${exit}): ${output}`);
  return output;
}
try {
  const start = Date.now();
  sandbox = await client.create({
    ...selected.create,
    plan: receipt.plan,
    timeoutSeconds: 180,
    networkPolicy: { type: 'deny-all' },
  });
  check.sandboxId = sandbox.id;
  await save();
  console.log(JSON.stringify({ stage: 'restore-created', sandboxId: sandbox.id }));
  await client.waitUntilRunning(sandbox.id, { timeoutMs: 90_000 });
  check.runningMs = Date.now() - start;
  await prepareWorkspace(client, sandbox.id, [], []);
  check.workspaceReadyMs = Date.now() - start;
  // Snapshot is clean: no previous browser profile, relay token or user files.
  await exec(
    'test ! -e /home/desktop/.computer-lab.json && test ! -d /home/desktop/.config/chromium && test -z "$(ls -A /home/bot/workspace/outputs)"',
  );
  for (const name of ['bootstrap.sh', 'startup.sh', 'bridge.py', 'welcome.html'])
    await client.upload(
      sandbox.id,
      `/tmp/computer-lab-${name}`,
      await readFile(new URL(`../desktop/${name}`, import.meta.url)),
    );
  await client.upload(
    sandbox.id,
    '/tmp/computer-lab-config.json',
    JSON.stringify({
      url: 'https://127.0.0.1:9',
      sessionId: 'offline-smoke',
      token: 'test-only',
      expiresAt: Date.now() + 60_000,
    }),
  );
  // Guest timeout bounds this process even if the client loses its connection.
  await exec(
    'nohup timeout -k 5 45 bash /tmp/computer-lab-bootstrap.sh > /tmp/snapshot-smoke.log 2>&1 < /dev/null &',
  );
  await exec(
    "timeout 35 bash -c 'until grep -q COMPUTER_LAB_BOOTSTRAP_READY /tmp/snapshot-smoke.log; do sleep .2; done'",
  );
  check.desktopReadyMs = Date.now() - start;
  await exec(`python3 - <<'PY'
import socket,struct,subprocess
s=socket.create_connection(('127.0.0.1',5900),timeout=15)
def read(n):
 b=b''
 while len(b)<n:
  d=s.recv(n-len(b))
  assert d
  b+=d
 return b
assert read(12)==b'RFB 003.008\\n'
s.sendall(b'RFB 003.008\\n')
assert 1 in read(read(1)[0])
s.sendall(b'\\x01');assert read(4)==b'\\0'*4
s.sendall(b'\\x01');info=read(24);read(struct.unpack('!I',info[20:])[0])
assert struct.unpack('!HH',info[:4])==(1280,800)
s.close()
subprocess.run(['runuser','-u','desktop','--','env','DISPLAY=:99','scrot','-o','/tmp/snapshot-check.png'],check=True,timeout=5)
print('Chromium visible, RFB handshake and screenshot passed')
PY`);
  // Exercise model -> key translation -> desktop bridge -> real Chromium.
  // Uppercase X11 keysyms can silently add Shift and break Ctrl+L.
  const navigation = (
    [
      { type: 'keypress', keys: ['CTRL', 'L'] },
      {
        type: 'type',
        text: 'data:text/html,<title>Browser navigation passed</title>Local navigation test',
      },
      { type: 'keypress', keys: ['ENTER'] },
    ] satisfies NativeAction[]
  ).flatMap(desktopActions);
  await client.upload(sandbox.id, '/tmp/navigation-check.json', JSON.stringify(navigation));
  await exec('chmod 644 /tmp/navigation-check.json');
  await exec(`runuser -u desktop -- env DISPLAY=:99 python3 - <<'PY'
import importlib.util,json,subprocess,time
spec=importlib.util.spec_from_file_location('bridge','/opt/computer-lab-bridge.py')
bridge=importlib.util.module_from_spec(spec);spec.loader.exec_module(bridge)
for action in json.load(open('/tmp/navigation-check.json')): bridge.execute(action)
deadline=time.monotonic()+5
while True:
 title=subprocess.check_output(['xdotool','getactivewindow','getwindowname']).decode()
 if 'Browser navigation passed' in title: break
 assert time.monotonic()<deadline, 'Browser did not navigate after translated Ctrl+L'
 time.sleep(.1)
PY`);
  check.navigationPassed = true;
  check.status = 'passed';
  await save();
  console.log(JSON.stringify(check));
} catch (error) {
  check.status = 'failed';
  await save();
  console.error(error instanceof Error ? error.message : 'Snapshot check failed');
  if (sandbox)
    console.error(
      await exec('tail -n 60 /tmp/computer-lab-vnc.log /tmp/snapshot-smoke.log').catch(
        (error: unknown) => (error instanceof Error ? error.message : 'Smoke log unavailable'),
      ),
    );
  process.exitCode = 1;
} finally {
  if (sandbox) {
    await client.terminate(sandbox.id);
    check.terminated = (await client.get(sandbox.id)).status === 'terminated';
    await save();
    console.log(
      JSON.stringify({
        stage: 'restore-cleanup',
        sandboxId: sandbox.id,
        terminated: check.terminated,
      }),
    );
    if (!check.terminated) process.exitCode = 1;
  }
}
