import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { readBotProgress } from '../src/storage/bot-progress.ts';

test('Postgres progress projection bounds history and excludes prompts, results and terminal partials', async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database) throw new Error('TEST_DATABASE_URL required');
  const client = new pg.Client({ connectionString: database });
  await client.connect();
  try {
    await client.query(
      'CREATE TEMP TABLE tasks(id text,bot_id text,json jsonb,created_at bigint,seq bigint)',
    );
    for (let i = 0; i < 25; i++) {
      const id = `task-${i}`;
      await client.query('INSERT INTO tasks VALUES($1,$2,$3,$4,$4)', [
        id,
        'bot',
        {
          id,
          status: i === 24 ? 'running' : 'completed',
          prompt: 'private input',
          result: 'private result',
          recovery: { resumeCount: 2, messages: ['private transcript'] },
          partialReply: {
            id: `reply-${id}-0`,
            text: 'visible reply',
            turn: 0,
            state: 'streaming',
            updatedAt: 42,
          },
        },
        i,
      ]);
    }
    await client.query("INSERT INTO tasks VALUES('other','other-bot','{}',26,26)");
    const store = {
      async query<Row extends pg.QueryResultRow = Record<string, unknown>>(
        sql: string,
        values: unknown[] = [],
      ): Promise<Row[]> {
        return (await client.query<Row>(sql, values)).rows;
      },
    };
    const progress = await readBotProgress(store, 'bot');
    assert.equal(progress.tasks.length, 20);
    assert.equal(progress.tasks[0].id, 'task-5');
    assert.equal(progress.tasks.at(-1)?.id, 'task-24');
    assert.equal(progress.tasks.at(-1)?.resumeCount, 2);
    assert.equal(progress.tasks.at(-1)?.partialReply?.text, 'visible reply');
    assert.equal(progress.tasks.filter((task) => task.partialReply).length, 1);
    assert.doesNotMatch(JSON.stringify(progress), /private|other-bot/);
  } finally {
    await client.end();
  }
});
