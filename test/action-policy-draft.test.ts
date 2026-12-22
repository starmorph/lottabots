import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeActionPolicy, type ActionPolicy } from '../shared/contracts/action-review.ts';
import { buildActionPolicy, categoryDecisions, specificRules } from '../web/lib/action-policy-draft.ts';

const policy: ActionPolicy = {
  version: 4,
  defaultDecision: 'ask',
  rules: [
    { category: 'commands', decision: 'allow' },
    { category: 'commands', decision: 'deny' },
    { category: 'connectors', decision: 'allow', tool: 'github_read' },
    { category: 'connectors', decision: 'deny', connectionId: 'conn-slack' },
  ],
};

test('category decisions use the strictest category-wide rule, else the default', () => {
  assert.deepEqual(categoryDecisions(policy), {
    commands: 'deny',
    computer: 'ask',
    connectors: 'ask',
    bot_setup: 'ask',
    files: 'ask',
    automation: 'ask',
    library: 'ask',
  });
  assert.deepEqual(specificRules(policy), policy.rules.slice(2));
});

test('saving an untouched policy keeps its rules, so tool-specific allow rules keep working', () => {
  const saved = buildActionPolicy(policy, categoryDecisions(policy), specificRules(policy));
  assert.deepEqual(saved, policy);
  assert.deepEqual(normalizeActionPolicy(saved), saved);
});

test('changing one category writes one explicit rule and leaves the others alone', () => {
  const saved = buildActionPolicy(
    policy,
    { ...categoryDecisions(policy), files: 'allow', commands: 'ask' },
    specificRules(policy),
  );
  assert.equal(saved.version, 4);
  assert.equal(saved.defaultDecision, 'ask');
  assert.deepEqual(saved.rules, [
    { category: 'commands', decision: 'ask' },
    { category: 'files', decision: 'allow' },
    ...policy.rules.slice(2),
  ]);
  assert.deepEqual(categoryDecisions(saved), { ...categoryDecisions(policy), files: 'allow', commands: 'ask' });
});
