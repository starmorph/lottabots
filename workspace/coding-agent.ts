import { runSharedCoding } from './shared-coding.ts';
// Standalone Node 24 guest module, uploaded with the workspace runner.
// No application imports, OIDC assertions, provider keys or host environment.
import {
  runCapturedProcess,
  combineCapturedResults,
  OUTPUT_CAPTURE_LIMIT,
  type CapturedExit,
} from './output-capture.ts';
import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

type Agent = 'codex' | 'claude_code' | 'builtin';
type Config = {
  agent: Agent;
  prompt: string;
  directory: string;
  model: string;
  exchangeDirectory: string;
};
type Exit = CapturedExit;
export const CODING_PACKAGES = {
  codex: '@openai/codex@0.155.1',
  claude_code: '@anthropic-ai/claude-code@2.1.316',
} as const;
const root = '/home/bot/workspace';
const env = {
  HOME: '/home/bot',
  PATH: '/opt/bot-node/bin:/usr/bin:/bin',
  CI: '1',
  DISABLE_TELEMETRY: '1',
  DO_NOT_TRACK: '1',
  GIT_TERMINAL_PROMPT: '0',
};

export function codingInvocation(
  config: Pick<Config, 'agent' | 'model'>,
  baseUrl: string,
): { binary: string; env: Record<string, string>; args: string[] } {
  if (config.agent === 'builtin') throw new Error('Shared coding has no external CLI invocation');
  if (config.agent === 'codex')
    return {
      binary: 'codex',
      env: {},
      args: [
        'exec',
        '--ephemeral',
        '--skip-git-repo-check',
        '--sandbox',
        'danger-full-access',
        '--model',
        config.model,
        '-c',
        'approval_policy="never"',
        '-c',
        'model_provider="render_gateway"',
        '-c',
        'model_providers.render_gateway.name="Render workload identity"',
        '-c',
        `model_providers.render_gateway.base_url=${JSON.stringify(baseUrl + '/v1')}`,
        '-c',
        'model_providers.render_gateway.wire_api="responses"',
        '-c',
        'model_providers.render_gateway.requires_openai_auth=false',
        '-c',
        'model_providers.render_gateway.request_max_retries=0',
        '-c',
        'model_providers.render_gateway.stream_max_retries=0',
        '-c',
        'model_providers.render_gateway.supports_websockets=false',
        '-c',
        'web_search="disabled"',
        '-',
      ],
    };
  return {
    binary: 'claude',
    env: {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_API_KEY: 'render-local-gateway-placeholder',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
      CLAUDE_CODE_MAX_RETRIES: '0',
    },
    args: [
      '--bare',
      '--print',
      '--model',
      config.model,
      '--output-format',
      'text',
      '--max-turns',
      '30',
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      'Read,Edit,Write,Glob,Grep,Bash',
    ],
  };
}
function run(
  command: string,
  args: string[],
  options: {
    cwd: string;
    input?: string;
    extraEnv?: Record<string, string>;
    milliseconds: number;
    limitBytes?: number;
  },
): Promise<Exit> {
  return runCapturedProcess(command, args, { ...options, env: { ...env, ...options.extraEnv } });
}

function parseConfig(value: unknown): Config {
  if (
    !value ||
    typeof value !== 'object' ||
    !('agent' in value) ||
    !('prompt' in value) ||
    !('directory' in value) ||
    !('model' in value) ||
    !('exchangeDirectory' in value) ||
    (value.agent !== 'codex' && value.agent !== 'claude_code' && value.agent !== 'builtin') ||
    typeof value.prompt !== 'string' ||
    value.prompt.length > 16000 ||
    typeof value.directory !== 'string' ||
    typeof value.model !== 'string' ||
    typeof value.exchangeDirectory !== 'string' ||
    !/^\/tmp\/bot-coding-[a-f0-9-]{36}$/.test(value.exchangeDirectory)
  )
    throw new Error('Invalid coding configuration');
  return {
    agent: value.agent,
    prompt: value.prompt,
    directory: value.directory,
    model: value.model,
    exchangeDirectory: value.exchangeDirectory,
  };
}
export async function runCodingAgent(
  value: unknown,
  gitEnv: Record<string, string> = {},
): Promise<Exit> {
  const config = parseConfig(value);
  const cwd = await realpath(resolve(root, config.directory));
  if (cwd !== root && !cwd.startsWith(root + '/'))
    throw new Error('Coding directory escapes the workspace');
  if (config.agent === 'builtin')
    return runSharedCoding({
      cwd,
      exchangeDirectory: config.exchangeDirectory,
      env: { ...env, ...gitEnv },
    });
  const prefix = `/home/bot/.local/coding/${config.agent}`;
  const binary = join(prefix, 'node_modules/.bin', config.agent === 'codex' ? 'codex' : 'claude');
  // npm resolves a pinned package; only the requested CLI is installed in this sandbox.
  const installed = await run(
    '/opt/bot-node/bin/npm',
    [
      'install',
      '--prefix',
      prefix,
      '--no-audit',
      '--no-fund',
      ...(config.agent === 'codex' ? ['--ignore-scripts'] : []),
      CODING_PACKAGES[config.agent],
    ],
    { cwd: root, milliseconds: 90_000 },
  );
  if (installed.status !== 0 || !installed.outputCapture.complete)
    return { ...installed, error: 'Coding CLI installation failed; inspect the captured output.' };
  let sequence = 0,
    active = false,
    ended = false;
  const server = createServer((req, res) => {
    void (async () => {
      // A rejected concurrent request must not release another request’s fence.
      let ownsRequest = false;
      try {
        const url = new URL(req.url || '/', 'http://localhost');
        const paths =
          config.agent === 'codex'
            ? ['/v1/responses', '/v1/responses/compact']
            : ['/v1/messages', '/v1/messages/count_tokens'];
        if (
          ended ||
          active ||
          req.method !== 'POST' ||
          !paths.includes(url.pathname) ||
          sequence >= 100
        ) {
          res.writeHead(403);
          res.end();
          return;
        }
        active = true;
        ownsRequest = true;
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const item of req) {
          const chunk = Buffer.isBuffer(item) ? item : Buffer.from(String(item));
          size += chunk.length;
          if (size > 4_000_000) throw new Error('Model input exceeds limit');
          chunks.push(chunk);
        }
        const id = ++sequence;
        const beta = req.headers['anthropic-beta'];
        // This is a private SDK exec stream, not CLI output or Workflow logs.
        process.stdout.write(
          JSON.stringify({
            id,
            path: url.pathname,
            body: Buffer.concat(chunks).toString('utf8'),
            ...(typeof beta === 'string' ? { beta } : {}),
          }) + '\n',
        );
        const deadline = Date.now() + 190_000;
        let reply: unknown;
        while (!ended && Date.now() < deadline) {
          try {
            reply = JSON.parse(
              await readFile(join(config.exchangeDirectory, `${id}.json`), 'utf8'),
            );
            break;
          } catch {
            await delay(50);
          }
        }
        if (
          !reply ||
          typeof reply !== 'object' ||
          !('status' in reply) ||
          typeof reply.status !== 'number' ||
          !('body' in reply) ||
          typeof reply.body !== 'string' ||
          !('contentType' in reply) ||
          !['application/json', 'text/event-stream'].includes(String(reply.contentType))
        )
          throw new Error('Model reply unavailable');
        res.writeHead(reply.status, { 'Content-Type': String(reply.contentType) });
        res.end(reply.body);
      } catch {
        res.writeHead(502);
        res.end('{"error":{"message":"Coding model gateway failed; do not retry"}}');
      } finally {
        if (ownsRequest) active = false;
      }
    })().catch(() => res.destroy());
  });
  server.requestTimeout = 200_000;
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Coding gateway did not bind');
    const invocation = codingInvocation(config, `http://127.0.0.1:${address.port}`);
    const executed = await run(binary, invocation.args, {
      limitBytes:
        OUTPUT_CAPTURE_LIMIT -
        installed.outputCapture.capturedStdoutBytes -
        installed.outputCapture.capturedStderrBytes,
      cwd,
      milliseconds: 600_000,
      extraEnv: { ...invocation.env, ...gitEnv },
      input: `Work only on the delegated task in this sandbox. Read AGENTS.md and repository guidance. Use rt/ for new branches. Do not commit, push, create PRs or send messages unless the task explicitly requests it. Never seek credentials or retry uncertain external writes. Report changed files, tests and blockers.\n\n${config.prompt}`,
    });
    return combineCapturedResults(installed, executed);
  } finally {
    ended = true;
    server.closeAllConnections();
    server.close();
  }
}
