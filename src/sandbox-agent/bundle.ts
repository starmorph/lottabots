import { isBuiltin } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const defaultEntry = fileURLToPath(new URL('../../workspace/agent.ts', import.meta.url));
const defaultArtifact = new URL('../../dist/sandbox-agent.mjs', import.meta.url);
let cached: Promise<string> | undefined;

/** Hosted workers load the build artifact without importing a bundler. Local
 * development builds current sources in memory unless an artifact is explicit. */
export function agentBundle(entry = defaultEntry): Promise<string> {
  if (entry !== defaultEntry) return buildAgentBundle(entry);
  return (cached ??= loadAgentBundle().catch((error: unknown) => {
    cached = undefined;
    throw error;
  }));
}

async function loadAgentBundle(): Promise<string> {
  const configured = process.env.SANDBOX_AGENT_BUNDLE;
  if (configured !== undefined || process.env.RENDER === 'true') {
    try {
      if (configured !== undefined && !configured.trim()) throw new Error('Empty artifact path');
      const code = await readFile(
        configured === undefined ? defaultArtifact : resolve(configured),
        'utf8',
      );
      if (!code.trim()) throw new Error('Empty artifact');
      return code;
    } catch {
      throw new Error('Sandbox agent build artifact is unavailable; run npm run build:agent');
    }
  }
  return buildAgentBundle();
}

/** Build the guest graph only, with no app configuration or environment loading.
 * This cannot replace the running frontend's .output directory. */
export async function buildAgentBundle(entry = defaultEntry): Promise<string> {
  const { build } = await import('vite');
  const result = await build({
    configFile: false,
    envFile: false,
    logLevel: 'silent',
    publicDir: false,
    ssr: { noExternal: true },
    build: {
      ssr: entry,
      target: 'node24',
      write: false,
      minify: false,
      sourcemap: false,
      rolldownOptions: {
        external: (id) => isBuiltin(id),
        output: { format: 'es', codeSplitting: false },
      },
    },
  });
  if (Array.isArray(result) || !('output' in result))
    throw new Error('Sandbox agent build returned an unexpected output');
  if (result.output.length !== 1 || result.output[0].type !== 'chunk')
    throw new Error('Sandbox agent must be one executable module');
  const chunk = result.output[0];
  if ([...chunk.imports, ...chunk.dynamicImports].some((id) => !isBuiltin(id)))
    throw new Error('Sandbox agent has an external runtime dependency');
  return chunk.code;
}
