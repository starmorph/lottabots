import { mkdir, writeFile } from 'node:fs/promises';
import { buildAgentBundle } from '../src/sandbox-agent/bundle.ts';

// Build from current sources even when the build host has RENDER=true or an
// artifact configured. Runtime must never substitute a stale generated bundle.
const code = await buildAgentBundle();
const directory = new URL('../dist/', import.meta.url);
await mkdir(directory, { recursive: true });
await writeFile(new URL('sandbox-agent.mjs', directory), code, { mode: 0o600 });
console.log('Built sandbox agent artifact');
