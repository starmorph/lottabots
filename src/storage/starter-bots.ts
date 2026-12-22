import { randomUUID } from 'node:crypto';
import type { Authorization } from '../../shared/contracts/entities.ts';
import { defaultAvatar } from '../../shared/contracts/avatar.ts';
import { BOT_DEFAULTS, type Store } from '../store.ts';
import { insertOnboardingWelcome } from './starter-welcome.ts';

/** Called only after trusted identity resolution; never reseeds a used workspace. */
export async function initializeTenantStarterBots(
  store: Store,
  scope: Authorization,
): Promise<void> {
  await store.transaction(async () => {
    await store.assertMembership(scope);
    await store.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `initial-bots:${scope.workspaceId}`,
    ]);
    const [initialized] = await store.query<{ id: string }>(
      "SELECT id FROM migrations WHERE id='initial-bots-v1'",
    );
    if (initialized) return;
    // Include deleted records: a tombstone is evidence the workspace was used.
    const [existing] = await store.query<{ id: string }>('SELECT id FROM bots LIMIT 1');
    if (!existing) {
      for (const template of BOT_DEFAULTS) {
        const id = `bot-${randomUUID()}`;
        await store.query('INSERT INTO bots(id,json) VALUES ($1,$2)', [
          id,
          {
            ...template,
            id,
            paused: false,
            avatar: defaultAvatar(id),
            createdAt: Date.now(),
            ...(template.templateId === 'onboarding'
              ? { onboarding: { version: 1, startedAt: Date.now(), explored: {}, completed: {} } }
              : {}),
          },
        ]);
        if (template.id === 'onboarding') await insertOnboardingWelcome(store, id);
      }
    }
    await store.query("INSERT INTO migrations(id,json) VALUES ('initial-bots-v1',$1)", [
      { initialized: true },
    ]);
  });
}
