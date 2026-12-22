import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { driveRequest, driveResult, mountedSandbox } from '../src/project-drives/reader.ts';
import { DriveRequests } from '../src/project-drives/requests.ts';
import { availableTools } from '../src/agent/tools.ts';
import { agentState } from '../shared/contracts/agent-values.ts';
import { Session } from '../src/session.ts';

test('folder browsing and bot filename search read the same moved file without following links', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'drive-reader-')),
    drive = join(root, 'drive');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(drive, 'projects', 'fiction'), { recursive: true });
  const path = 'projects/fiction/moved-story.md',
    content = 'a'.repeat(32767) + '🌲 ending';
  await writeFile(join(drive, path), content);
  await symlink(root, join(drive, 'escape'));
  await symlink(join(drive, path), join(drive, 'alias'));
  async function inspect(mode: Parameters<typeof driveRequest>[0], args: Record<string, unknown>) {
    const req = driveRequest(mode, args),
      script = fileURLToPath(new URL('../workspace/drive_reader.py', import.meta.url));
    const { stdout } = await promisify(execFile)('python3', [
      '-I',
      script,
      drive,
      Buffer.from(JSON.stringify(req)).toString('base64'),
    ]);
    return driveResult(req, JSON.parse(stdout));
  }
  assert.deepEqual(await inspect('list', {}), {
    entries: [{ path: 'projects', directory: true }],
    incomplete: false,
    nextOffset: null,
  });
  assert.deepEqual(await inspect('find', { query: 'STORY' }), {
    entries: [{ path, directory: false }],
    incomplete: false,
    nextOffset: null,
  });
  assert.deepEqual(await inspect('snapshot', { path }), { content, nextOffset: null });
  await assert.rejects(inspect('snapshot', { path: 'alias' }));
  await writeFile(join(drive, 'large.md'), 'x'.repeat(300001));
  await assert.rejects(inspect('snapshot', { path: 'large.md' }), /300 KB/);
  const upload = {
    path: 'uploads/pattern.bin',
    base64: Buffer.from([0, 2, 255, 1]).toString('base64'),
  };
  const receipt = await inspect('upload', upload);
  assert.deepEqual(await inspect('upload', upload), receipt);
  await assert.rejects(inspect('upload', { ...upload, base64: 'AQ==' }), /different file/);
  assert.deepEqual(await inspect('attachment', { path: upload.path }), { base64: upload.base64 });
  await assert.rejects(inspect('attachment', { path: 'alias' }));
  const newPath = 'projects/short/story.md',
    create = { path: newPath, content: 'One ending.' };
  const creates = await Promise.allSettled([inspect('create', create), inspect('create', create)]);
  assert.equal(creates.filter((r) => r.status === 'fulfilled').length, 1);
  await assert.rejects(inspect('edit', { path: newPath, oldText: 'gone', newText: 'no' }));
  await inspect('edit', { path: newPath, oldText: 'One', newText: 'Another' });
  assert.deepEqual(await inspect('read', { path: newPath }), {
    content: 'Another ending.',
    nextOffset: null,
  });
  await assert.rejects(inspect('create', { path: 'escape/outside.md', content: 'no' }));
  await assert.rejects(inspect('edit', { path: 'alias', oldText: 'a', newText: 'b' }));
  const first = await inspect('read', { path });
  assert.ok('content' in first && first.nextOffset);
  const last = await inspect('read', { path, offset: first.nextOffset });
  assert.ok('content' in last && last.nextOffset === null);
  assert.equal(first.content + last.content, content);
  for (const invalid of ['alias', 'escape/drive/' + path, '../drive/' + path, '/etc/passwd'])
    await assert.rejects(inspect('read', { path: invalid }));
});

test('drive discovery needs a current assigned mount and file permission, works without shell or desktop', () => {
  const ready = { enabledTools: ['files'], driveFilesAvailable: true };
  const names = (input: Parameters<typeof availableTools>[0]) =>
    availableTools(input).map((t) => t.name);
  assert.ok(names(agentState(ready)).includes('find_drive_files'));
  assert.ok(names(agentState(ready)).includes('read_drive_file'));
  assert.ok(!names(ready).includes('run_command'));
  for (const state of [
    { enabledTools: ['files'] },
    { ...ready, enabledTools: [] },
    { ...ready, prompt: 'u there?' },
  ])
    assert.ok(!names(state).includes('find_drive_files'));
  const session = new Session(300);
  Object.assign(session, {
    botId: 'reader',
    projectDriveId: 'team',
    sandboxId: 'sandbox',
    workspaceReady: true,
  });
  assert.equal(mountedSandbox('reader', 'team', session), 'sandbox');
  assert.ok(!mountedSandbox('reader', 'different', session));
  assert.ok(!mountedSandbox('another', 'team', session));
  session.stopped = true;
  assert.ok(!mountedSandbox('reader', 'team', session));
});

test('drive Workflow receives an opaque request, validates membership at claim and delivery and expires on restart', async () => {
  const reads = new DriveRequests();
  let id = '',
    valid = true;
  const dispatch = async (name: string, ...args: unknown[]) => {
    assert.equal(name, 'inspect-drive');
    assert.equal(args.length, 1);
    id = String(args[0]);
    return 'run';
  };
  const submit = () =>
    reads.run(dispatch, 'sandbox', driveRequest('find', { query: 'story' }), async () => {
      if (!valid) throw Error('revoked');
    });
  const first = submit();
  assert.equal((await reads.claim(id)).request.query, 'story');
  await assert.rejects(reads.claim(id), /stale/);
  const page = {
    entries: [{ path: 'projects/story.md', directory: false }],
    incomplete: false,
    nextOffset: null,
  };
  await reads.complete(id, page);
  assert.deepEqual(await first, page);
  await assert.rejects(reads.complete(id, page), /stale/);
  const second = submit();
  await reads.claim(id);
  valid = false;
  await reads.complete(id, page);
  await assert.rejects(second, /revoked/);
  const third = submit();
  await assert.rejects(reads.claim(id), /revoked/);
  await assert.rejects(third, /access changed/);
  const fourth = submit();
  reads.close();
  await assert.rejects(fourth, /stopped/);
  await assert.rejects(reads.claim(id), /stale/);
});
