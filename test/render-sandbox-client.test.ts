import test from 'node:test';
import assert from 'node:assert/strict';
import { sandboxClient } from '../src/render.ts';

test('sandbox client reuse is bounded to the current credentials and workspace', () => {
  const token = process.env.RENDER_API_KEY;
  const owner = process.env.RENDER_WORKSPACE_ID;
  try {
    process.env.RENDER_API_KEY = 'test-token-one';
    process.env.RENDER_WORKSPACE_ID = 'test-workspace-one';
    const first = sandboxClient();
    assert.equal(sandboxClient(), first);
    process.env.RENDER_WORKSPACE_ID = 'test-workspace-two';
    const second = sandboxClient();
    assert.notEqual(second, first);
    assert.equal(sandboxClient(), second);
    process.env.RENDER_API_KEY = 'test-token-two';
    assert.notEqual(sandboxClient(), second);
  } finally {
    if (token === undefined) delete process.env.RENDER_API_KEY;
    else process.env.RENDER_API_KEY = token;
    if (owner === undefined) delete process.env.RENDER_WORKSPACE_ID;
    else process.env.RENDER_WORKSPACE_ID = owner;
    // A clean checkout has no live credentials. Never require a key during cleanup.
    if (token) sandboxClient();
    else assert.throws(() => sandboxClient(), /token is required/i);
  }
});
