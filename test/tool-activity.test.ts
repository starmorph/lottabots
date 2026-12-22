import test from 'node:test';
import assert from 'node:assert/strict';
import { activityMetadata } from '../src/activity.ts';
import { teamTools } from '../src/agent/tools.ts';
import { CORE_TOOL_CATALOG } from '../shared/contracts/tool-capability.ts';
import { toolActivityLabel } from '../shared/contracts/tool-activity.ts';

void test('every registered model tool retains its identity in public lifecycle metadata', () => {
  const names = new Set([
    ...teamTools.map(({ name }) => name),
    ...CORE_TOOL_CATALOG.flatMap(({ tools }) => tools),
    'list_connector_tools',
    'call_connector_tool',
  ]);
  for (const tool of names) {
    assert.deepEqual(
      activityMetadata({
        phase: 'tool',
        state: 'started',
        tool,
        args: 'PRIVATE',
        output: 'PRIVATE',
      }),
      { phase: 'tool', state: 'started', tool },
    );
    assert.notEqual(toolActivityLabel(tool), 'Tool name unavailable', tool);
  }
});

void test('unknown, malformed and legacy missing names never expose worker-controlled text', () => {
  for (const tool of [
    undefined,
    'SECRET',
    'private_tool_secret',
    'read_file; cat /secret',
    'constructor',
    'toString',
    'x'.repeat(200),
  ]) {
    assert.deepEqual(activityMetadata({ phase: 'tool', state: 'finished', tool }), {
      phase: 'tool',
      state: 'finished',
    });
    assert.equal(toolActivityLabel(tool), 'Tool name unavailable');
  }
  assert.deepEqual(activityMetadata({ phase: 'thinking', state: 'started', tool: 'save_note' }), {
    phase: 'thinking',
    state: 'started',
  });
});
