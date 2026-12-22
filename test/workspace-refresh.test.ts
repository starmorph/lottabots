import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../web/lib/api.ts';
import { workspaceRefreshInterval } from '../web/lib/workspace-refresh.ts';

const idle = { paused: false, tasks: [], desktop: null };
test('workspace polling slows only at rest and stops on a lost session', () => {
  assert.equal(workspaceRefreshInterval([idle], null, true), 5000);
  assert.equal(workspaceRefreshInterval([idle], null, true, 27000), 27000);
  assert.equal(workspaceRefreshInterval([], null, false), 5000);
  assert.equal(workspaceRefreshInterval([{ ...idle, deletingAt: 1 }], null, true), 1500);
  assert.equal(
    workspaceRefreshInterval(
      [{ ...idle, workspace: { id: 'w', status: 'starting', ready: false, stopped: false } }],
      null,
      true,
    ),
    1500,
  );
  assert.equal(workspaceRefreshInterval(undefined, new Error('offline'), false), 1500);
  assert.equal(workspaceRefreshInterval([idle], new ApiError('signed out', 401), true), false);
});
test('all bots keep the active refresh interval and disconnected fallback', () => {
  for (const status of ['running', 'queued', 'dispatching']) {
    const busy = { ...idle, tasks: [{ status }] };
    assert.equal(workspaceRefreshInterval([idle, busy], null, true), 1500);
    assert.equal(workspaceRefreshInterval([idle, busy], null, true, 27000), 9000);
    assert.equal(workspaceRefreshInterval([idle, busy], null, false), 250);
    assert.equal(workspaceRefreshInterval([{ ...busy, paused: true }], null, false), 5000);
  }
});
