import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  readFile,
  writeFile,
  copyFile,
  mkdir,
  rm,
  access,
  realpath,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { parseOutputCapture } from '../shared/contracts/command-output.ts';
import { join } from 'node:path';
import {
  runCapturedProcess,
  combineCapturedResults,
  OUTPUT_CAPTURE_LIMIT,
} from '../workspace/output-capture.ts';
import { record } from '../shared/contracts/validation.ts';

const cwd = process.cwd();
const run = (source: string, options: { milliseconds?: number; limitBytes?: number } = {}) =>
  runCapturedProcess(process.execPath, ['-e', source], {
    cwd,
    env: {},
    milliseconds: 3000,
    ...options,
  });

void test('stream capture preserves stdout and stderr beyond former tail limits on success and nonzero exit', async () => {
  for (const exitCode of [0, 7]) {
    const result = await run(
      `process.stdout.write('start-'+ 'x'.repeat(30000)+'-end');process.stderr.write('error-start-'+ 'y'.repeat(16000)+'-end');process.exitCode=${exitCode}`,
    );
    assert.equal(result.status, exitCode);
    assert.equal(result.stdout, 'start-' + 'x'.repeat(30000) + '-end');
    assert.equal(result.stderr, 'error-start-' + 'y'.repeat(16000) + '-end');
    assert.deepEqual(result.outputCapture, {
      complete: true,
      stdoutBytes: 30010,
      stderrBytes: 16016,
      capturedStdoutBytes: 30010,
      capturedStderrBytes: 16016,
      limitBytes: OUTPUT_CAPTURE_LIMIT,
    });
  }
});

void test('UTF-8 sequences split across pipe writes remain exact', async () => {
  const text = 'before-😀é漢字-after';
  const result = await run(
    `const bytes=Buffer.from(${JSON.stringify(text)}); let i=0;const timer=setInterval(()=>{process.stdout.write(bytes.subarray(i,i+1));if(++i===bytes.length)clearInterval(timer)},2)`,
  );
  assert.equal(result.stdout, text);
  assert.equal(result.outputCapture.capturedStdoutBytes, Buffer.byteLength(text));
  assert.equal(result.outputCapture.complete, true);
});

void test('combined output limit stops execution, preserves prefixes, and never emits a partial UTF-8 character', async () => {
  const result = await run("process.stdout.write('abc😀tail');setInterval(()=>{},1000)", {
    limitBytes: 5,
  });
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, 'abc');
  assert.equal(result.outputCapture.complete, false);
  assert.equal(result.outputCapture.reason, 'output_limit');
  assert.equal(result.outputCapture.stderrBytes, 0);
  assert.equal(result.outputCapture.stdoutBytes, Buffer.byteLength('abc😀tail'));
  assert.equal(result.outputCapture.capturedStdoutBytes, 3);
  assert.equal(result.outputCapture.capturedStderrBytes, 0);
  assert.doesNotMatch(result.stdout, /�/);
});

void test('timeout returns preceding output and kills the process group including descendants', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'capture-group-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = join(dir, 'escaped');
  const result = await run(
    `const {spawn}=require('node:child_process');spawn(process.execPath,['-e',${JSON.stringify(`setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'escaped'),500)`)}],{stdio:'inherit'});process.stdout.write('before timeout');process.stderr.write('diagnostic');setInterval(()=>{},1000)`,
    { milliseconds: 200 },
  );
  assert.equal(result.stdout, 'before timeout');
  assert.equal(result.stderr, 'diagnostic');
  assert.equal(result.outputCapture.reason, 'timeout');
  assert.equal(result.outputCapture.complete, false);
  await new Promise((resolve) => setTimeout(resolve, 600));
  await assert.rejects(access(marker));
});

void test('spawn failure is an explicit incomplete result rather than a thrown-away transcript', async () => {
  const result = await runCapturedProcess('/definitely/missing/capture-program', [], {
    cwd,
    env: {},
    milliseconds: 1000,
  });
  assert.equal(result.outputCapture.complete, false);
  assert.equal(result.outputCapture.reason, 'spawn_error');
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

void test('coding install and execution share one bounded transcript without tail slicing', async () => {
  const installed = await run(
    "process.stdout.write('install-'+ 'x'.repeat(20000));process.stderr.write('install diagnostics')",
  );
  const executed = await run(
    "process.stdout.write('coding-'+ 'y'.repeat(22000));process.stderr.write('coding diagnostics');process.exitCode=2",
    {
      limitBytes:
        OUTPUT_CAPTURE_LIMIT -
        installed.outputCapture.capturedStdoutBytes -
        installed.outputCapture.capturedStderrBytes,
    },
  );
  const combined = combineCapturedResults(installed, executed);
  assert.equal(combined.status, 2);
  assert.equal(combined.stdout, installed.stdout + executed.stdout);
  assert.equal(combined.stderr, installed.stderr + executed.stderr);
  assert.equal(combined.outputCapture.complete, true);
  assert.equal(combined.outputCapture.capturedStdoutBytes, Buffer.byteLength(combined.stdout));
  assert.equal(combined.outputCapture.limitBytes, OUTPUT_CAPTURE_LIMIT);
});

void test('guest adapter retains full process output when output collection rejects an unsafe file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'capture-adapter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'workspace');
  await mkdir(root);
  const source = await readFile(new URL('../workspace/skills.mjs', import.meta.url), 'utf8');
  // Only relocate the guest's fixed workspace for this local child process.
  await writeFile(
    join(dir, 'skills.mjs'),
    source.replace("const root='/home/bot/workspace';", `const root=${JSON.stringify(root)};`),
  );
  await copyFile(
    new URL('../workspace/output-capture.ts', import.meta.url),
    join(dir, 'output-capture.ts'),
  );
  const input = join(dir, 'input.json'),
    output = join(dir, 'result.json');
  await writeFile(
    input,
    JSON.stringify({
      skills: [],
      attachments: [],
      files: [],
      operation: {
        name: 'run_command',
        args: {
          command:
            "printf 'full-original-output'; printf 'full-original-error' >&2; ln -s /tmp outputs/unsafe",
        },
      },
    }),
  );
  const processResult = await runCapturedProcess(
    process.execPath,
    [join(dir, 'skills.mjs'), 'run', input, output],
    { cwd: dir, env: {}, milliseconds: 3000 },
  );
  assert.equal(processResult.status, 0);
  const result = record(JSON.parse(await readFile(output, 'utf8')));
  assert.equal(result.stdout, 'full-original-output');
  assert.equal(result.stderr, 'full-original-error');
  assert.match(String(result.error), /regular files/);
  assert.equal(record(result.outputCapture).complete, true);
});

void test('both streams share the production cap and metadata records retained versus observed bytes', async () => {
  const result = await run(
    "process.stdout.write('x'.repeat(750000));process.stderr.write('y'.repeat(750000));setInterval(()=>{},1000)",
  );
  const capture = parseOutputCapture(result.outputCapture);
  assert.equal(capture.reason, 'output_limit');
  assert.equal(capture.capturedStdoutBytes + capture.capturedStderrBytes, OUTPUT_CAPTURE_LIMIT);
  assert.ok(capture.stdoutBytes + capture.stderrBytes > OUTPUT_CAPTURE_LIMIT);
  assert.equal(result.stdout, 'x'.repeat(capture.capturedStdoutBytes));
  assert.equal(result.stderr, 'y'.repeat(capture.capturedStderrBytes));
});

for (const outcome of ['nonzero', 'timeout', 'output_limit'] as const) {
  void test(`coding guest preserves installation and CLI output on ${outcome}`, async (t) => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'capture-coding-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const root = join(dir, 'workspace'),
      prefix = join(dir, 'cli');
    await mkdir(root);
    await mkdir(join(prefix, 'node_modules/.bin'), { recursive: true });
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const script = (body: string) => `#!/bin/bash
exec ${quote(process.execPath)} -e ${quote(body)}
`;
    const npm = join(dir, 'npm');
    await writeFile(
      npm,
      script(
        "process.stdout.write('installer-output\\n');process.stderr.write('installer-error\\n')",
      ),
      { mode: 0o755 },
    );
    const ending =
      outcome === 'nonzero'
        ? 'process.exitCode=3'
        : outcome === 'timeout'
          ? 'setInterval(()=>{},1000)'
          : "process.stdout.write('x'.repeat(1100000));setInterval(()=>{},1000)";
    await writeFile(
      join(prefix, 'node_modules/.bin/codex'),
      script(
        "process.stdout.write('coding-prefix\\n');process.stderr.write('coding-error\\n');" +
          ending,
      ),
      { mode: 0o755 },
    );
    const original = await readFile(
      new URL('../workspace/coding-agent.ts', import.meta.url),
      'utf8',
    );
    const relocated = original
      .replace("const root = '/home/bot/workspace';", `const root = ${JSON.stringify(root)};`)
      .replace(
        'const prefix = `/home/bot/.local/coding/${config.agent}`;',
        `const prefix = ${JSON.stringify(prefix)};`,
      )
      .replace("'/opt/bot-node/bin/npm'", JSON.stringify(npm))
      .replace('milliseconds: 600_000', 'milliseconds: 1500');
    const modulePath = join(dir, 'coding-agent.ts');
    await writeFile(modulePath, relocated);
    await copyFile(new URL('../workspace/shared-coding.ts', import.meta.url), join(dir, 'shared-coding.ts'));
    await copyFile(
      new URL('../workspace/output-capture.ts', import.meta.url),
      join(dir, 'output-capture.ts'),
    );
    const config = {
      agent: 'codex',
      prompt: 'fixture',
      directory: '.',
      model: 'fixture',
      exchangeDirectory: '/tmp/bot-coding-00000000-0000-0000-0000-000000000000',
    };
    const resultPath = join(dir, 'result.json');
    const child = await run(
      `import(${JSON.stringify(pathToFileURL(modulePath).href)}).then(async ({runCodingAgent})=>require('node:fs').writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify(await runCodingAgent(${JSON.stringify(config)}))))`,
      { milliseconds: 5000 },
    );
    assert.equal(child.status, 0, child.stderr);
    const result = record(JSON.parse(await readFile(resultPath, 'utf8')));
    assert.ok(
      typeof result.stdout === 'string' &&
        result.stdout.startsWith('installer-output\ncoding-prefix\n'),
    );
    assert.ok(
      typeof result.stderr === 'string' &&
        result.stderr.startsWith('installer-error\ncoding-error\n'),
    );
    const capture = parseOutputCapture(result.outputCapture);
    if (outcome === 'nonzero') {
      assert.equal(result.status, 3);
      assert.equal(capture.complete, true);
    } else {
      assert.equal(capture.complete, false);
      assert.equal(capture.reason, outcome);
    }
    assert.equal(capture.limitBytes, OUTPUT_CAPTURE_LIMIT);
  });
}

for (const capped of [false, true]) {
  void test(`skill installation ${capped ? 'reports its smaller output cap' : 'retains stdout and stderr on success'}`, async (t) => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'capture-install-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const root = join(dir, 'workspace');
    await mkdir(root);
    const npm = join(dir, 'npx');
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const fakeInstall = `const fs=require('node:fs');fs.mkdirSync('.agents/skills/example',{recursive:true});fs.writeFileSync('.agents/skills/example/SKILL.md','# Example');process.stdout.write('x'.repeat(${capped ? 600000 : 30000}));process.stderr.write('installation diagnostics');${capped ? 'setInterval(()=>{},1000)' : ''}`;
    await writeFile(
      npm,
      `#!/bin/bash\nexec ${quote(process.execPath)} -e ${quote(fakeInstall)}\n`,
      { mode: 0o755 },
    );
    const source = await readFile(new URL('../workspace/skills.mjs', import.meta.url), 'utf8');
    await writeFile(
      join(dir, 'skills.mjs'),
      source
        .replace("const root='/home/bot/workspace';", `const root=${JSON.stringify(root)};`)
        .replace("'/opt/bot-node/bin/npx'", JSON.stringify(npm)),
    );
    await copyFile(
      new URL('../workspace/output-capture.ts', import.meta.url),
      join(dir, 'output-capture.ts'),
    );
    const input = join(dir, 'input.json'),
      output = join(dir, 'result.json');
    await writeFile(
      input,
      JSON.stringify({
        skills: [],
        attachments: [],
        files: [],
        operation: { name: 'install_skill', args: { source: 'fixture', skills: ['example'] } },
      }),
    );
    const processResult = await runCapturedProcess(
      process.execPath,
      [join(dir, 'skills.mjs'), 'run', input, output],
      { cwd: dir, env: {}, milliseconds: 5000 },
    );
    assert.equal(processResult.status, 0, processResult.stderr);
    const result = record(JSON.parse(await readFile(output, 'utf8')));
    const capture = parseOutputCapture(result.outputCapture);
    assert.equal(capture.limitBytes, 500000);
    if (capped) {
      assert.equal(capture.reason, 'output_limit');
      assert.ok(typeof result.error === 'string' && result.error.includes('output capture limit'));
      assert.ok(typeof result.stdout === 'string' && result.stdout.startsWith('x'.repeat(30000)));
    } else {
      assert.equal(result.stdout, 'x'.repeat(30000));
      assert.equal(result.stderr, 'installation diagnostics');
      assert.equal(capture.complete, true);
      assert.equal(result.error, undefined);
      assert.ok(Array.isArray(result.skills) && result.skills.length === 1);
    }
  });
}
