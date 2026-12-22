import type { Server } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { frontendEnvironment, type hostedConfig } from './config.ts';
type HostedConfig = ReturnType<typeof hostedConfig>;

export function serverPort(server: Server): number {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a listening TCP server');
  return address.port;
}
export async function listen(server: Server, port: number, host = '127.0.0.1') {
  server.listen(port, host);
  await once(server, 'listening');
  return serverPort(server);
}
export function launchFrontend(
  config: HostedConfig,
  apiPort: number,
  onFailure: (error: Error) => void,
) {
  const child = spawn(process.execPath, ['.output/server/index.mjs'], {
    stdio: 'inherit',
    env: frontendEnvironment(config, apiPort),
  });
  let closing = false;
  const exited = new Promise((resolve) => child.once('close', resolve));
  child.on('error', () => {
    if (!closing) onFailure(new Error('Frontend failed to start'));
  });
  child.on('exit', () => {
    if (!closing) onFailure(new Error('Frontend exited'));
  });
  return {
    port: config.frontendPort,
    async close() {
      closing = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
export async function frontendReady(port: number, signal: AbortSignal) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        redirect: 'manual',
      });
      await r.body?.cancel();
      if (r.status === 200) return;
    } catch {
      signal.throwIfAborted();
    }
    await sleep(250, undefined, { signal });
  }
  throw new Error('Frontend did not become ready');
}
