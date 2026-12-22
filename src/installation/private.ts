import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { equal } from '../session.ts';
import { data, json } from '../http/primitives.ts';
import { administer, type Installation } from './database.ts';

export function installerServer(settings: Installation, secret: string) {
  if (
    [settings.code, settings.runtimePassword, settings.writerPassword, secret].some(
      (x) => x.length < 32,
    ) ||
    new Set([settings.code, settings.runtimePassword, settings.writerPassword, secret]).size !== 4
  )
    throw Error('Distinct installation secrets required');
  let pending = 0;
  return createServer((req, res) => {
    void (async () => {
      res.setHeader('Cache-Control', 'no-store');
      if (
        req.method !== 'POST' ||
        req.url !== '/' ||
        !equal(req.headers.authorization, 'Bearer ' + secret)
      ) {
        json(res, 403, {});
        return;
      }
      if (pending >= 8) {
        json(res, 503, {});
        return;
      }
      pending++;
      try {
        json(res, 200, await administer(settings, await data(req, 65536)));
      } catch {
        json(res, 400, { error: 'Team operation unavailable' });
      } finally {
        pending--;
      }
    })().catch(() => res.destroy());
  });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const url = env.TENANCY_ADMIN_DATABASE_URL || '';
  if (!/^dpg-[a-z0-9-]+$/.test(new URL(url).hostname))
    throw Error('Internal Render database required');
  installerServer(
    {
      url,
      schema: 'bots_private',
      runtime: 'bots_runtime',
      writer: 'bots_writer',
      code: env.SETUP_CODE || '',
      runtimePassword: env.RUNTIME_PASSWORD || '',
      writerPassword: env.WRITER_PASSWORD || '',
    },
    env.TEAM_SECRET || '',
  ).listen(Number(env.PORT || 10000), '0.0.0.0');
}
