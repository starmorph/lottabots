import { record } from '../shared/contracts/validation.ts';
import { isDeepStrictEqual } from 'node:util';
import { defaultAvatar } from '../shared/contracts/avatar.ts';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, BOT_DEFAULTS } from '../src/store.ts';
import { localDatabaseUrl } from './local-postgres.ts';
import { ONBOARDING_WELCOME_MESSAGE } from '../shared/contracts/bot-templates.ts';
import { onboardingWelcomeId } from '../src/storage/starter-welcome.ts';

export async function migrateSqlite(path: string, store: Store) {
  const source = new DatabaseSync(path, { readOnly: true });
  try {
    source.exec('BEGIN');
    const tables = [
      'bots',
      'chats',
      'tasks',
      'desktops',
      'artifacts',
      'receipts',
      'events',
      'requests',
    ];
    const rows = Object.fromEntries(
      tables.map((table) => [table, source.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
    );
    const digest = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    return await store.transaction(async () => {
      const [previous] = await store.query<{
        json: { digest: string; importedAt: string; counts: Record<string, number> };
      }>("SELECT json FROM migrations WHERE id='sqlite-import-v1'");
      if (previous) {
        if (previous.json.digest !== digest)
          throw new Error('SQLite source changed after import; refusing to merge or overwrite');
        return { ...previous.json, alreadyImported: true };
      }
      for (const table of tables.filter((t) => t !== 'bots' && t !== 'chats'))
        if ((await store.query(`SELECT 1 FROM ${table} LIMIT 1`)).length)
          throw new Error('Destination contains app data; migration requires a fresh database');
      const bots = await store.bots();
      for (const bot of bots) {
        const defaults = BOT_DEFAULTS.find((d) => d.id === bot.id);
        const { createdAt, onboarding, ...settings } = bot;
        if (createdAt !== undefined && (!Number.isSafeInteger(createdAt) || createdAt < 0))
          throw new Error('Destination bot settings have changed; refusing to overwrite');
        if (
          onboarding !== undefined &&
          (!defaults ||
            defaults.templateId !== 'onboarding' ||
            !Number.isSafeInteger(onboarding.startedAt) ||
            onboarding.startedAt < 0 ||
            !isDeepStrictEqual(onboarding, {
              version: 1,
              startedAt: onboarding.startedAt,
              explored: {},
              completed: {},
            }))
        )
          throw new Error('Destination contains onboarding progress; refusing to overwrite');
        const expected = defaults && { ...defaults, paused: false };
        if (
          !expected ||
          (!isDeepStrictEqual(settings, expected) &&
            !isDeepStrictEqual(settings, { ...expected, avatar: defaultAvatar(bot.id) }))
        )
          throw new Error('Destination bot settings have changed; refusing to overwrite');
      }
      const chats = await store.query<{ id: string; bot_id: string; json: unknown }>(
        'SELECT id,bot_id,json FROM chats',
      );
      if (chats.length) {
        const welcome = chats[0],
          json = record(welcome.json);
        if (
          chats.length !== 1 ||
          bots.length !== BOT_DEFAULTS.length ||
          welcome.bot_id !== 'onboarding' ||
          welcome.id !== onboardingWelcomeId('onboarding') ||
          !Number.isSafeInteger(json.time) ||
          !isDeepStrictEqual(json, {
            id: welcome.id,
            kind: 'assistant',
            content: ONBOARDING_WELCOME_MESSAGE,
            time: json.time,
          })
        )
          throw new Error('Destination contains app data; migration requires a fresh database');
        await store.query('DELETE FROM chats WHERE id=$1', [welcome.id]);
      }
      await store.query('DELETE FROM bots');
      for (const table of tables) {
        for (const sourceRow of rows[table]) {
          const row: Record<string, unknown> = { ...sourceRow };
          if (row.json !== undefined) {
            if (typeof row.json !== 'string') throw new Error('Invalid SQLite JSON');
            row.json = JSON.parse(row.json) as unknown;
          }
          if (table === 'artifacts') {
            if (!(row.content instanceof Uint8Array)) throw new Error('Invalid SQLite artifact');
            const content = Buffer.from(row.content);
            row.content = content;
            const json = record(row.json);
            if (
              createHash('sha256').update(content).digest('hex') !== json.sha256 ||
              content.length !== json.bytes
            )
              throw new Error(`Artifact integrity check failed: ${String(row.id)}`);
          }
          const columns = Object.keys(row);
          await store.query(
            `INSERT INTO ${table}(${columns.join(',')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(',')})`,
            Object.values(row),
          );
        }
        if (['chats', 'events'].includes(table))
          await store.query(
            `SELECT setval(pg_get_serial_sequence('${table}','seq'),coalesce((SELECT max(seq) FROM ${table}),1),(SELECT count(*)>0 FROM ${table}))`,
          );
        const [{ count }] = await store.query(`SELECT count(*) AS count FROM ${table}`);
        if (Number(count) !== rows[table].length) throw new Error(`Row count mismatch: ${table}`);
      }
      for (const a of rows.artifacts) {
        if (typeof a.id !== 'string' || !(a.content instanceof Uint8Array))
          throw new Error('Invalid SQLite artifact');
        const restored = await store.artifact(a.id, true);
        if (!restored.content!.equals(Buffer.from(a.content)))
          throw new Error('Artifact bytes changed during migration');
      }
      const report = {
        digest,
        importedAt: new Date().toISOString(),
        counts: Object.fromEntries(tables.map((t) => [t, rows[t].length])),
      };
      await store.query("INSERT INTO migrations VALUES ('sqlite-import-v1',$1)", [report]);
      return report;
    });
  } finally {
    source.close();
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const store = await Store.open(process.env.DATABASE_URL || localDatabaseUrl());
  try {
    console.log(
      JSON.stringify(
        await migrateSqlite(resolve(process.argv[2] || '.data/render-bots.sqlite'), store),
        null,
        2,
      ),
    );
  } finally {
    await store.close();
  }
}
