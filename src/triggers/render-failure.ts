import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { isRecord } from '../../shared/contracts/validation.ts';
import { body, json } from '../http/primitives.ts';

export const RENDER_FAILURE_PATH = '/workspaces/hooks/render-failures';
export type RenderFailureConfig = {
  signingSecret: string;
  triggerToken: string;
  workspaceId: string;
};
export type RenderFailureDelivery = {
  deliveryId: string;
  authenticatedAt: number;
  payload: {
    type: 'render-deployment-failed';
    sentAt: string;
    workspaceId: string;
    event: {
      id: string;
      type: 'build_ended' | 'deploy_ended';
      timestamp: string;
      serviceId: string;
      serviceName: string;
      status: 'failed';
    };
  };
};

function signingKey(secret: string) {
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret))
    throw new Error('Invalid Render webhook signing secret');
  const key = Buffer.from(secret.slice(6), 'base64');
  if (key.length < 32 || key.toString('base64') !== secret.slice(6))
    throw new Error('Invalid Render webhook signing secret');
  return key;
}

export function renderFailureConfig(
  env: Record<string, string | undefined>,
): RenderFailureConfig | undefined {
  const signingSecret = env.RENDER_FAILURE_WEBHOOK_SECRET;
  const triggerToken = env.RENDER_FAILURE_TRIGGER_TOKEN;
  const workspaceId = env.RENDER_FAILURE_WORKSPACE_ID;
  if (!signingSecret && !triggerToken && !workspaceId) return undefined;
  if (!signingSecret || !triggerToken || !workspaceId || !/^tea-[a-z0-9]+$/.test(workspaceId))
    throw new Error('Set all three RENDER_FAILURE webhook settings together');
  signingKey(signingSecret);
  if (triggerToken.length > 2000 || triggerToken.split('.').length !== 2)
    throw new Error('Invalid Render failure trigger token');
  return { signingSecret, triggerToken, workspaceId };
}

/** Verify the original bytes before parsing. Render uses Standard Webhooks signatures. */
export function verifyRenderFailure(
  raw: Buffer,
  headers: IncomingHttpHeaders,
  config: RenderFailureConfig,
  now = Date.now(),
): RenderFailureDelivery | null {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signatures = headers['webhook-signature'];
  if (
    raw.length > 16000 ||
    typeof id !== 'string' ||
    !/^evt-[a-zA-Z0-9_-]{1,100}$/.test(id) ||
    typeof timestamp !== 'string' ||
    !/^\d{1,12}$/.test(timestamp) ||
    typeof signatures !== 'string' ||
    signatures.length > 2000 ||
    Math.abs(now - Number(timestamp) * 1000) > 300000
  )
    throw new Error('Invalid Render webhook');
  const expected = createHmac('sha256', signingKey(config.signingSecret))
    .update(`${id}.${timestamp}.`)
    .update(raw)
    .digest();
  const valid = signatures.split(' ').some((signature) => {
    if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(signature)) return false;
    const bytes = Buffer.from(signature.slice(3), 'base64');
    return bytes.length === expected.length && timingSafeEqual(bytes, expected);
  });
  if (!valid) throw new Error('Invalid Render webhook');
  const value: unknown = JSON.parse(raw.toString('utf8'));
  if (!isRecord(value) || !isRecord(value.data) || value.data.id !== id)
    throw new Error('Invalid Render event');
  if (value.type !== 'build_ended' && value.type !== 'deploy_ended') return null;
  if (value.data.status === 'succeeded' || value.data.status === 'canceled') return null;
  if (
    value.data.status !== 'failed' ||
    typeof value.timestamp !== 'string' ||
    !Number.isFinite(Date.parse(value.timestamp)) ||
    typeof value.data.serviceId !== 'string' ||
    !/^srv-[a-z0-9]+$/.test(value.data.serviceId) ||
    typeof value.data.serviceName !== 'string' ||
    value.data.serviceName.length > 256
  )
    throw new Error('Invalid Render failure event');
  return {
    deliveryId: id,
    authenticatedAt: Number(timestamp) * 1000,
    payload: {
      type: 'render-deployment-failed',
      // Event time stays stable across retries; the signed delivery timestamp proves freshness.
      sentAt: value.timestamp,
      workspaceId: config.workspaceId,
      event: {
        id,
        type: value.type,
        timestamp: value.timestamp,
        serviceId: value.data.serviceId,
        serviceName: value.data.serviceName,
        status: 'failed',
      },
    },
  };
}

export async function renderFailureRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  config: RenderFailureConfig | undefined,
  deliver: (delivery: RenderFailureDelivery, token: string) => Promise<unknown>,
) {
  if (path !== RENDER_FAILURE_PATH) return false;
  if (req.method !== 'POST') return json(res, 405, { error: 'POST required' });
  if (!config) return json(res, 503, { error: 'Render failure receiver is not configured' });
  let delivery: RenderFailureDelivery | null;
  try {
    if (req.headers['content-type']?.split(';')[0] !== 'application/json')
      throw new Error('JSON required');
    delivery = verifyRenderFailure(await body(req, 16000), req.headers, config);
  } catch {
    return json(res, 400, { error: 'Render webhook rejected' });
  }
  if (!delivery) return json(res, 200, { status: 'ignored' });
  try {
    await deliver(delivery, config.triggerToken);
    return json(res, 200, { status: 'received' });
  } catch {
    // Render may retry delivery. The event ID and stable payload reuse the atomic receipt.
    return json(res, 503, { error: 'Investigator unavailable' });
  }
}
