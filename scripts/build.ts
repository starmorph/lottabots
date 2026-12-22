import { once } from 'node:events';
import { readdir, rm, stat } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
// Validate the actual provider requests before replacing any generated output.
// These contract tests use synthetic responses and never access model credentials.
const contracts = spawnSync('npm', ['run', 'check:agent-contracts'], { stdio: 'inherit' });
if (contracts.status !== 0) process.exit(contracts.status ?? 1);
// Nitro can retain removed public assets between builds. Clear only generated
// output so a legacy index.html cannot shadow the current Start route.
await rm(new URL('../.output/', import.meta.url), { recursive: true, force: true });
const child = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], {
  stdio: 'inherit',
});
await once(child, 'exit');
if (child.exitCode !== 0) process.exit(child.exitCode ?? 1);

// Match Vite's 500 kB warning threshold for emitted browser chunks. A route
// accidentally importing every feature eagerly should fail the production check.
const assets = new URL('../.output/public/assets/', import.meta.url);
for (const name of await readdir(assets)) {
  if (!name.endsWith('.js')) continue;
  const { size } = await stat(new URL(name, assets));
  if (size > 500_000)
    throw new Error(`${name} is ${size} bytes. Split the client chunk below 500 kB.`);
}
