import test from 'node:test';
import assert from 'node:assert/strict';
import { webhookMessage, WEBHOOK_PAYLOAD_MARKER } from '../shared/contracts/webhook-message.ts';

test('webhook presentation separates instructions and formats nested payloads without interpreting them', () => {
  const payload = { text: '<script>untrusted</script>', nested: { value: '🪝' } };
  const result = webhookMessage(`Investigate.${WEBHOOK_PAYLOAD_MARKER}${JSON.stringify(payload)}`);
  assert.equal(result.instructions, 'Investigate.');
  assert.equal(result.payload, JSON.stringify(payload, null, 2));
});

test('unknown or malformed webhook formats preserve all visible text', () => {
  for (const content of ['Older format', ...['{', 'null', '[]', '1'].map((value) => `Instructions${WEBHOOK_PAYLOAD_MARKER}${value}`)]) {
    assert.deepEqual(webhookMessage(content), { instructions: content });
  }
});
