import test from 'node:test';
import assert from 'node:assert/strict';
import workerThreads, { Worker } from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';
import { validateSchema, validateValue } from '../src/connections/schema.ts';
import { McpClient, compileTool } from '../src/connections/mcp.ts';
import { record } from '../shared/contracts/validation.ts';

// Count real isolated validators; no schema evaluation is mocked.
test('discovery and service projection reuse validated schemas across connection checks', async (t) => {
  let workers = 0;
  t.mock.method(
    workerThreads,
    'Worker',
    class extends Worker {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        super(...args);
        workers++;
      }
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const tools = Array.from({ length: 77 }, (_, index) => ({
    name: `notion_tool_${index}`,
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', maxLength: index + 1 } },
    },
    annotations: { readOnlyHint: true },
  }));
  const client = new McpClient({
    endpoint: 'https://tools.example/mcp',
    fetch: async (_url, init) => {
      const request = record(JSON.parse(String(init?.body)) as unknown);
      if (request.method === 'notifications/initialized')
        return new Response(null, { status: 202 });
      return Response.json({
        jsonrpc: '2.0',
        id: request.id,
        result:
          request.method === 'initialize'
            ? { protocolVersion: '2025-11-25', capabilities: { tools: {} } }
            : { tools },
      });
    },
  });
  const discovered = await client.listTools();
  assert.equal(discovered.length, 77);
  assert.equal(workers, 77);
  for (const tool of discovered)
    await compileTool({ name: tool.name, inputSchema: tool.inputSchema });
  await client.listTools();
  assert.equal(
    workers,
    77,
    'projection and repeat checks must not restart validators for unchanged schemas',
  );
  const changed = { type: 'object', properties: { query: { type: 'number' } } };
  await validateSchema(changed);
  assert.equal(workers, 78, 'changed schemas still require isolated validation');
  assert.equal(await validateValue(changed, { query: 'wrong' }), false);
  assert.equal(workers, 79, 'values are always checked in an isolated worker');
  await assert.rejects(validateSchema({ ...changed, $async: true }), { code: 'invalid_tools' });
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(validateSchema({ type: 'nonexistent' }), { code: 'invalid_tools' });
  }
  assert.equal(workers, 81, 'failed validation must never populate the cache');
});
