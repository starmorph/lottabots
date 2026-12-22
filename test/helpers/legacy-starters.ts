import type { Store } from '../../src/store.ts';
import { LEGACY_CORE_TOOLS } from '../../shared/contracts/tool-capability.ts';
import { ONBOARDING_WELCOME_MESSAGE } from '../../shared/contracts/bot-templates.ts';
import { onboardingWelcomeId } from '../../src/storage/starter-welcome.ts';

/** Explicit fixture for older runtime scenarios that exercise granted tools.
 * Production starters have no optional grants. Never use this to reopen a fixture.
 */
export async function initializeLegacyStarterFixture(store: Store): Promise<void> {
  await store.transaction(async () => {
    const [initialized] = await store.query<{ id: string }>(
      "SELECT id FROM migrations WHERE id='test-legacy-starters-v1'",
    );
    if (initialized) return;
    const bots = await store.bots();
    const byName = new Map(bots.map((bot) => [bot.name, bot]));
    if (
      bots.length !== 4 ||
      ['Personal', 'Bot builder', 'Public Comms', 'Onboarding'].some((name) => !byName.has(name))
    )
      throw new Error('Legacy starter fixtures require a newly provisioned workspace');
    const onboarding = byName.get('Onboarding');
    if (!onboarding) throw new Error('Starter missing from fixture');
    await store.query(
      "DELETE FROM chats WHERE bot_id=$1 AND id=$2 AND json->>'kind'='assistant' AND json->>'content'=$3",
      [onboarding.id, onboardingWelcomeId(onboarding.id), ONBOARDING_WELCOME_MESSAGE],
    );
    const [used] = await store.query<{ used: boolean }>(
      'SELECT EXISTS(SELECT 1 FROM tasks UNION ALL SELECT 1 FROM chats UNION ALL SELECT 1 FROM desktops) AS used',
    );
    if (used.used) throw new Error('Legacy starter fixtures cannot overwrite used workspaces');
    for (const [source, name] of [
      ['Personal', 'Scout'],
      ['Bot builder', 'Maker'],
      ['Public Comms', 'Reviewer'],
      ['Onboarding', 'Onboarding'],
    ]) {
      const bot = byName.get(source);
      if (!bot) throw new Error('Starter missing from fixture');
      const saved =
        name === 'Onboarding'
          ? bot
          : { ...bot, name, instructions: '', enabledTools: [...LEGACY_CORE_TOOLS] };
      // Keep the historical fixture order while preserving IDs and avatars.
      await store.query(
        "UPDATE bots SET seq=nextval(pg_get_serial_sequence('bots','seq')),json=$2 WHERE id=$1",
        [bot.id, saved],
      );
    }
    await store.query("INSERT INTO migrations(id,json) VALUES('test-legacy-starters-v1',$1)", [
      { initialized: true },
    ]);
  });
}
