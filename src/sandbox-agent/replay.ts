import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ModelMessage } from '@tanstack/ai';
import type { ModelResult, TranscriptMessage } from '../../shared/contracts/model.ts';
import { modelResult } from '../../shared/contracts/agent-values.ts';
import { recoveryHash } from '../recovery/service.ts';

const proofField = 'renderBotsReplayV1';
const invalid = () => new Error('Provider replay is unverified or changed. Send a new task.');

/** Stable across Workflow steps/restarts; never sent to a guest. Task IDs are host-owned. */
export function taskReplayKey(taskId: string, secret = process.env.BRIDGE_SECRET): string {
  if (!secret || secret.length < 32 || !taskId)
    throw new Error('Provider replay signing is not configured');
  return createHmac('sha256', secret)
    .update(JSON.stringify(['render-bots-replay-v1', taskId]))
    .digest('hex');
}

function withoutProof(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((message) => {
    const { metadata, ...rest } = message;
    if (!metadata) return rest;
    const { [proofField]: _proof, ...clean } = metadata;
    return { ...rest, ...(Object.keys(clean).length ? { metadata: clean } : {}) };
  });
}

/** Proof lives in opaque replay metadata so existing guest/checkpoint codecs preserve it. */
export function providerReplay(key: string = randomBytes(32).toString('hex')) {
  if (key.length < 32) throw new Error('Invalid provider replay key');
  const digest = (message: TranscriptMessage) =>
    createHmac('sha256', key).update(recoveryHash(message)).digest('hex');
  return {
    sign(value: ModelResult): ModelResult {
      // Match RPC/date normalization before signing; never mutate adapter-owned objects.
      const wire: unknown = JSON.parse(JSON.stringify(value));
      const result = modelResult(wire);
      if (!result.modelMessages) return result;
      const messages = withoutProof(result.modelMessages);
      if (!messages.length || messages.some((message) => message.role !== 'assistant'))
        throw invalid();
      const proof = digest({ role: 'assistant', content: result.content, modelMessages: messages });
      messages[0] = { ...messages[0], metadata: { ...messages[0].metadata, [proofField]: proof } };
      return { ...result, modelMessages: messages };
    },
    verify(messages: TranscriptMessage[]): TranscriptMessage[] {
      return messages.map((message) => {
        if (!message.modelMessages) return message;
        const proof: unknown = message.modelMessages[0]?.metadata?.[proofField];
        if (
          message.role !== 'assistant' ||
          typeof proof !== 'string' ||
          !/^[a-f0-9]{64}$/.test(proof)
        )
          throw invalid();
        const clean = { ...message, modelMessages: withoutProof(message.modelMessages) };
        if (!timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(digest(clean), 'hex')))
          throw invalid();
        return clean;
      });
    },
  };
}
