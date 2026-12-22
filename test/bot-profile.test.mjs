import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBotProfile, normalizeEnabledTools } from '../shared/contracts/bot-profile.ts';

test('general-purpose profiles accept empty instructions and never derive a role or tools', () => {
  assert.deepEqual(normalizeBotProfile({ name: '  Atlas  ' }), { name: 'Atlas', instructions: '' });
  assert.deepEqual(normalizeBotProfile({ name: 'Reviewer', instructions: '', role: 'admin', enabledTools: ['computer'] }), {
    name: 'Reviewer', instructions: '', enabledTools: ['computer'],
  });
  assert.deepEqual(normalizeBotProfile({ name: 'Maker', instructions: '  Any task I ask for.  ' }), {
    name: 'Maker', instructions: 'Any task I ask for.',
  });
});

test('profile validation bounds input while allowing instructions to be cleared', () => {
  for (const input of [null, [], { name: '' }, { name: ' '.repeat(4) }, { name: 'x'.repeat(41) },
    { name: 'Bot', instructions: 3 }, { name: 'Bot', instructions: 'x'.repeat(24001) }, { name: 'Bot\0' }]) {
    assert.throws(() => normalizeBotProfile(input));
  }
  assert.equal(normalizeBotProfile({ name: 'Bot', instructions: '   ' }).instructions, '');
});

test('tool configuration is explicit, allowlisted and independent of identity', () => {
  const catalog = ['computer', 'artifacts', 'handoff'];
  assert.deepEqual(normalizeEnabledTools([], catalog), []);
  assert.deepEqual(normalizeEnabledTools(['handoff', 'artifacts', 'handoff'], catalog), ['artifacts', 'handoff']);
  for (const input of [undefined, 'computer', ['admin'], [null], Array(33).fill('computer')]) {
    assert.throws(() => normalizeEnabledTools(input, catalog));
  }
});
