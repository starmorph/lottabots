import test from 'node:test';
import assert from 'node:assert/strict';
import { parseToolCatalogIds, assertAvailableToolSelection } from '../shared/contracts/tool-catalog.ts';
import { CORE_TOOL_CATALOG } from '../shared/contracts/tool-capability.ts';

test('settings use the active server catalog during a mixed-version release', () => {
  const old = parseToolCatalogIds({ version: 1, tools: CORE_TOOL_CATALOG.filter((tool) => tool.id !== 'coding') });
  assert.throws(() => assertAvailableToolSelection(['computer', 'coding'], old), /Available tools changed/);
  assert.doesNotThrow(() => assertAvailableToolSelection(['computer'], old));
  const current = parseToolCatalogIds({ version: 1, tools: CORE_TOOL_CATALOG });
  assert.doesNotThrow(() => assertAvailableToolSelection(['computer', 'coding'], current));
});

test('catalog validation rejects malformed or ambiguous choices', () => {
  for (const value of [null, { version: 2, tools: [] }, { version: 1, tools: [null] }, { version: 1, tools: [{ id: 'coding' }, { id: 'coding' }] }, { version: 1, tools: [{ id: 3 }] }])
    assert.throws(() => parseToolCatalogIds(value));
  assert.deepEqual(parseToolCatalogIds({ version: 1, tools: [] }), []);
});
