import { isInteger, isJsonValue, isRecord } from './validation.ts';

export const AGENT_RPC_MAX_BYTES = 20_000_000;
export const AGENT_RPC_MAX_FRAMES = 20_000;
export const AGENT_RPC_MAX_PENDING = 32;

/** Faults contain only deliberately selected, sanitized fields. Never serialize an Error. */
export type AgentRpcFault = {
  message: string;
  id?: string;
  kind?: string;
  httpStatus?: number;
};
export type AgentRpcFrame =
  | { version: 1; type: 'request'; id: number; method: string; params: unknown }
  | { version: 1; type: 'reply'; id: number; ok: true; value: unknown }
  | { version: 1; type: 'reply'; id: number; ok: false; fault: AgentRpcFault };

const keys = (value: Record<string, unknown>, allowed: string[]) =>
  Object.keys(value).every((key) => allowed.includes(key));
const identifier = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && /^[a-zA-Z0-9_.:-]+$/.test(value);

export function parseAgentRpcFault(value: unknown): AgentRpcFault {
  if (
    !isRecord(value) ||
    !keys(value, ['message', 'id', 'kind', 'httpStatus']) ||
    typeof value.message !== 'string' ||
    !value.message.length ||
    value.message.length > 2000 ||
    (value.id !== undefined && !identifier(value.id, 128)) ||
    (value.kind !== undefined && !identifier(value.kind, 64)) ||
    (value.httpStatus !== undefined &&
      (!isInteger(value.httpStatus) || value.httpStatus < 100 || value.httpStatus > 599))
  )
    throw new Error('Invalid agent bridge fault');
  return {
    message: value.message,
    ...(value.id === undefined ? {} : { id: value.id }),
    ...(value.kind === undefined ? {} : { kind: value.kind }),
    ...(value.httpStatus === undefined ? {} : { httpStatus: value.httpStatus }),
  };
}

export function parseAgentRpcFrame(value: unknown): AgentRpcFrame {
  if (
    !isJsonValue(value) ||
    !isRecord(value) ||
    value.version !== 1 ||
    !isInteger(value.id) ||
    value.id < 1 ||
    value.id > AGENT_RPC_MAX_FRAMES ||
    Buffer.byteLength(JSON.stringify(value)) > AGENT_RPC_MAX_BYTES
  )
    throw new Error('Invalid agent bridge frame');
  if (
    value.type === 'request' &&
    keys(value, ['version', 'type', 'id', 'method', 'params']) &&
    identifier(value.method, 80) &&
    Object.hasOwn(value, 'params')
  )
    return {
      version: 1,
      type: 'request',
      id: value.id,
      method: value.method,
      params: value.params,
    };
  if (value.type === 'reply') {
    if (
      value.ok === true &&
      keys(value, ['version', 'type', 'id', 'ok', 'value']) &&
      Object.hasOwn(value, 'value')
    )
      return { version: 1, type: 'reply', id: value.id, ok: true, value: value.value };
    if (value.ok === false && keys(value, ['version', 'type', 'id', 'ok', 'fault']))
      return {
        version: 1,
        type: 'reply',
        id: value.id,
        ok: false,
        fault: parseAgentRpcFault(value.fault),
      };
  }
  throw new Error('Invalid agent bridge envelope');
}

/** Snapshot before queuing a send; optional object fields follow JSON wire semantics. */
export function snapshotAgentRpcFrame(frame: AgentRpcFrame): AgentRpcFrame {
  const encoded = JSON.stringify(frame);
  if (Buffer.byteLength(encoded) > AGENT_RPC_MAX_BYTES)
    throw new Error('Agent bridge frame exceeds limit');
  const value: unknown = JSON.parse(encoded);
  return parseAgentRpcFrame(value);
}
