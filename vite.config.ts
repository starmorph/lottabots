import { generateNotificationWorker } from './scripts/generate-notification-worker.ts';
import { defineConfig } from 'vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { nitro } from 'nitro/vite';
import { frontendVersion } from './scripts/frontend-version.ts';
await generateNotificationWorker();
const version = frontendVersion();
export default defineConfig(({ command }) => ({
  define: { 'import.meta.env.VITE_APP_VERSION': JSON.stringify(version.id) },
  plugins: [
    version.plugin,
    tailwindcss(),
    tanstackStart({ srcDirectory: 'web' }),
    command === 'build'
      ? nitro({ compressPublicAssets: { gzip: true, brotli: true, zstd: false } })
      : null,
    react(),
  ],
  server: {
    host: '127.0.0.1',
    port: Number(process.env.PORT) || 4320,
    strictPort: true,
    hmr: { path: '/__vite_hmr' },
  },
}));
