import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBotProfile } from '../shared/contracts/bot-profile.ts';
import { normalizeBotCreation } from '../shared/contracts/bot-creation.ts';
import { normalizeBotCustomization } from '../shared/contracts/bot-customization.ts';
import { botInstructionsWarning } from '../shared/contracts/bot-instructions.ts';
import { defaultPolicy, parsePolicy } from '../src/multiplayer/policy.ts';
import { testStore } from './helpers/model-database.ts';

test('private, shared, and tool instructions accept 24000 characters without truncation', () => {
  const instructions = '界'.repeat(24_000);
  assert.equal(
    normalizeBotProfile({ name: 'Long guide', instructions }).instructions,
    instructions,
  );
  assert.equal(
    normalizeBotCreation({ name: 'Long guide', instructions }).instructions,
    instructions,
  );
  assert.equal(
    normalizeBotCustomization({ instructions, expectedInstructions: instructions }).instructions,
    instructions,
  );
  assert.equal(
    parsePolicy({ ...defaultPolicy(), sharedInstructions: instructions }).sharedInstructions,
    instructions,
  );
  const tooLong = instructions + 'x';
  assert.throws(() => normalizeBotProfile({ name: 'Long guide', instructions: tooLong }), /24000/);
  assert.throws(() => normalizeBotCreation({ name: 'Long guide', instructions: tooLong }), /24000/);
  assert.throws(
    () => normalizeBotCustomization({ instructions: tooLong, expectedInstructions: instructions }),
    /24000/,
  );
  assert.throws(
    () => normalizeBotCustomization({ instructions, expectedInstructions: tooLong }),
    /expectedInstructions/,
  );
  assert.throws(() => parsePolicy({ ...defaultPolicy(), sharedInstructions: tooLong }), /24000/);
});

test('instruction warning begins above 6000 and does not make otherwise valid profiles fail', () => {
  assert.equal(botInstructionsWarning('x'.repeat(6000)), undefined);
  const instructions = 'x'.repeat(6001);
  assert.match(botInstructionsWarning(instructions) ?? '', /6,001 \/ 24,000/);
  assert.equal(normalizeBotProfile({ name: 'Guide', instructions }).instructions, instructions);
});

test('long bot instructions survive creation and editing through storage', async (t) => {
  const store = await testStore(t);
  const instructions = 'A'.repeat(24_000);
  const bot = await store.createBot({ name: 'Long guide', instructions }, 'long-guide');
  assert.equal((await store.bot(bot.id)).instructions, instructions);
  const edited = 'B'.repeat(24_000);
  await store.updateBotProfile(bot.id, { name: bot.name, instructions: edited });
  assert.equal((await store.bot(bot.id)).instructions, edited);
  await assert.rejects(
    store.updateBotProfile(bot.id, { name: bot.name, instructions: edited + 'x' }),
    /24000/,
  );
  assert.equal((await store.bot(bot.id)).instructions, edited);
});
