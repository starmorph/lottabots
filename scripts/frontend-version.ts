import { randomUUID } from 'node:crypto';
import type { Plugin } from 'vite';

/** One identity for both the loaded bundle and its publicly served release marker. */
export function frontendVersion(): { id: string; plugin: Plugin } {
  const id = randomUUID();
  return {
    id,
    plugin: {
      name: 'frontend-version',
      apply: 'build',
      generateBundle() {
        if (this.environment.name !== 'client') return;
        this.emitFile({
          type: 'asset',
          fileName: 'app-version.json',
          source: JSON.stringify({ version: id }),
        });
      },
    },
  };
}
