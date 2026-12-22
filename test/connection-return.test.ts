import test from 'node:test';
import assert from 'node:assert/strict';
import { connectionReturn } from '../shared/contracts/connection-return.ts';

const connections = [
  { id: 'github', definitionId: 'github-app' },
  { id: 'slack', definitionId: 'slack' },
];

test('failed Slack returns select Slack and display only an allowlisted reason', () => {
  const result = connectionReturn(new URLSearchParams('connection=reconnect_required&connection_id=slack&connection_failure=oauth_client_rejected'), connections);
  assert.equal(result?.connectionId, 'slack');
  assert.match(result?.error ?? '', /client credentials/);
  const unknown = connectionReturn(new URLSearchParams('connection=reconnect_required&connection_failure=SECRET_CANARY'), connections);
  assert.equal(unknown?.connectionId, null);
  assert.equal(unknown?.error?.includes('SECRET_CANARY'), false);
});

test('unidentified callbacks never fall back to GitHub; installation returns still do', () => {
  assert.equal(connectionReturn(new URLSearchParams('connection=reconnect_required'), connections)?.connectionId, null);
  assert.equal(connectionReturn(new URLSearchParams('connection=connected&connection_id=missing'), connections)?.connectionId, null);
  assert.equal(connectionReturn(new URLSearchParams('setup_action=update'), connections)?.connectionId, 'github');
  assert.deepEqual(connectionReturn(new URLSearchParams('connection=connected&connection_id=slack'), connections), { connectionId: 'slack', error: null });
});
