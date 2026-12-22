import { randomUUID } from 'node:crypto';
import { workerRecovery } from '../recovery/worker.ts';
import { relay } from '../worker-relay.ts';
import type { WorkerCall } from '../recovery/protocol.ts';
import type { TranscriptMessage } from '../../shared/contracts/model.ts';
import { persistRecoveryPayload } from './journal-writer.ts';

/** Fixed synthetic journal lifecycle; no model request, command, or sandbox is executed. */
export async function verifyRecoveryStorage(taskId: string, attemptId: string) {
  if (![taskId, attemptId].every((id) => /^[a-f0-9-]{36}$/.test(id)))
    throw new Error('Invalid recovery diagnostic identity');
  const executionId = randomUUID();
  const call: WorkerCall = (operation, input = {}) =>
    relay(`tasks/${taskId}`, operation, { ...input, attemptId, executionId });
  const modelConfiguration = {
    provider: process.env.MODEL_PROVIDER || 'openai',
    model: process.env.OPENAI_MODEL || 'gpt-6.1-sol',
    protocolVersion: 1,
  };
  await call('claim', { modelConfiguration });
  const recovery = workerRecovery(call, { journalWriter: persistRecoveryPayload });
  await recovery.load();
  const source =
    'Synthetic recovery transport fixture: const source = "<script>example</script>";\n'.repeat(
      200,
    );
  const messages: TranscriptMessage[] = [
    { role: 'user', content: [{ type: 'text', text: source }] },
  ];
  await recovery.checkpoint({ turn: 0, messages, attachmentsLoaded: true });
  const syntheticCall = {
    type: 'tool_use' as const,
    id: 'diagnostic-command',
    name: 'run_command',
    input: { command: 'synthetic; not executed' },
  };
  const first = await recovery.run('model:0', messages, async () => ({
    content: [syntheticCall],
    stop_reason: 'tool_use',
  }));
  messages.push({ role: 'assistant', content: first.content });
  let syntheticExecutions = 0;
  const result = await recovery.run('tool:0:0', syntheticCall, async () => {
    syntheticExecutions++;
    return { stdout: source, exitCode: 0 };
  });
  messages.push({
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: syntheticCall.id,
        content: [{ type: 'text', text: JSON.stringify(result) }],
      },
    ],
  });
  await recovery.checkpoint({ turn: 1, messages, attachmentsLoaded: true });
  const second = await recovery.run('model:1', messages, async () => ({
    content: [{ type: 'text' as const, text: source }],
    stop_reason: 'end_turn',
  }));
  if (second.content[0]?.text !== source || syntheticExecutions !== 1)
    throw new Error('Recovery diagnostic did not preserve its result');
  await call('finish', {
    text: 'Recovery transport verification completed. No command, model request, or sandbox was executed.',
  });
  return {
    ok: true,
    syntheticExecutions,
    commandsExecuted: 0,
    modelRequests: 0,
    sandboxesCreated: 0,
  };
}
