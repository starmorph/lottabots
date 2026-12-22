import { readFile, writeFile } from 'node:fs/promises';
import { transformWithOxc } from 'vite';

export async function generateNotificationWorker(check = false) {
  const source = await readFile(
    new URL('../browser-workers/notifications.ts', import.meta.url),
    'utf8',
  );
  // Use the lockfile-pinned transformer rather than Node's version-dependent type stripper.
  const transformed = await transformWithOxc(source, 'notifications.ts');
  const compiled = transformed.code.replace(/^export \{\};\s*$/m, '');
  const output = `// Generated from browser-workers/notifications.ts. Do not edit.\n${compiled}`;
  const path = new URL('../public/notifications-sw.js', import.meta.url);
  if (check) {
    if ((await readFile(path, 'utf8').catch(() => '')) !== output)
      throw new Error('Notification worker is stale. Run npm run notifications:generate.');
  } else if ((await readFile(path, 'utf8').catch(() => '')) !== output)
    await writeFile(path, output);
}
if (import.meta.main) await generateNotificationWorker(process.argv.includes('--check'));
