import { build } from 'vite';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const root = new URL('../', import.meta.url);
const destination = new URL('public/mermaid/', root);
await build({
  configFile: false,
  publicDir: false,
  logLevel: 'warn',
  build: {
    outDir: fileURLToPath(destination),
    emptyOutDir: true,
    lib: {
      entry: fileURLToPath(new URL('web/mermaid/renderer.ts', root)),
      name: 'BotsMermaid',
      formats: ['iife'],
      fileName: () => 'renderer.js',
    },
  },
});
await cp(new URL('web/mermaid/index.html', root), new URL('index.html', destination));
await writeFile(
  new URL('LICENSE.mermaid', destination),
  await readFile(new URL('node_modules/mermaid/LICENSE', root)),
);
await cp(
  new URL('node_modules/mermaid/THIRD_PARTY_NOTICES', root),
  new URL('THIRD_PARTY_NOTICES', destination),
);
