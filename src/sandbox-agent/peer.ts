import {
  AGENT_RPC_MAX_FRAMES,
  AGENT_RPC_MAX_PENDING,
  parseAgentRpcFault,
  parseAgentRpcFrame,
  snapshotAgentRpcFrame,
  type AgentRpcFault,
  type AgentRpcFrame,
} from '../../shared/contracts/agent-rpc.ts';

export class RpcRemoteError extends Error {
  readonly fault: AgentRpcFault;
  constructor(fault: AgentRpcFault) {
    super(fault.message);
    this.name = 'RpcRemoteError';
    this.fault = parseAgentRpcFault(fault);
  }
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
export type AgentRpcPeerOptions = {
  send: (frame: AgentRpcFrame) => Promise<void>;
  handle: (method: string, params: unknown) => Promise<unknown>;
  encodeError?: (error: unknown) => AgentRpcFault;
  timeoutMs?: number;
  maxPending?: number;
};

/** A single execution's private channel. A lost send is terminal, never replayed. */
export class AgentRpcPeer {
  private readonly options: AgentRpcPeerOptions;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private lastReceivedId = 0;
  private received = 0;
  private active = 0;
  private failure?: Error;
  private sending = Promise.resolve();
  constructor(options: AgentRpcPeerOptions) {
    const { timeoutMs = 780_000, maxPending = AGENT_RPC_MAX_PENDING } = options;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 1_200_000)
      throw new Error('Invalid agent bridge timeout');
    if (!Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > AGENT_RPC_MAX_PENDING)
      throw new Error('Invalid agent bridge pending limit');
    this.options = { ...options, timeoutMs, maxPending };
  }

  get closed(): boolean {
    return this.failure !== undefined;
  }

  request(method: string, params: unknown = null): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending.size >= this.options.maxPending!) {
      this.fail(new Error('Agent bridge pending limit exceeded'));
      return Promise.reject(this.failure);
    }
    let frame: AgentRpcFrame;
    try {
      frame = snapshotAgentRpcFrame({
        version: 1,
        type: 'request',
        id: this.nextId + 1,
        method,
        params: params ?? null,
      });
    } catch {
      this.fail(new Error('Invalid outbound agent bridge frame'));
      return Promise.reject(this.failure);
    }
    const id = ++this.nextId;
    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(
        () => this.fail(new Error('Agent bridge response timed out; execution was not retried')),
        this.options.timeoutMs,
      );
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
    });
    void this.send(frame).catch((error: unknown) => this.fail(error));
    return result;
  }

  /** Dispatch without waiting: nested callbacks must be able to enter the same channel. */
  accept(value: unknown): void {
    if (this.failure) throw this.failure;
    try {
      const frame = parseAgentRpcFrame(value);
      if (++this.received > AGENT_RPC_MAX_FRAMES)
        throw new Error('Agent bridge frame limit exceeded');
      if (frame.type === 'reply') {
        const pending = this.pending.get(frame.id);
        if (!pending) throw new Error('Unknown or repeated agent bridge reply');
        this.pending.delete(frame.id);
        clearTimeout(pending.timer);
        if (frame.ok) pending.resolve(frame.value);
        else pending.reject(new RpcRemoteError(frame.fault));
        return;
      }
      if (frame.id !== this.lastReceivedId + 1)
        throw new Error('Agent bridge request is repeated or out of order');
      if (this.active >= this.options.maxPending!)
        throw new Error('Agent bridge incoming request limit exceeded');
      this.lastReceivedId = frame.id;
      this.active++;
      void this.respond(frame).catch((error: unknown) => this.fail(error));
    } catch (error) {
      this.fail(error);
      throw this.failure;
    }
  }

  fail(error: unknown = new Error('Agent bridge closed')): void {
    if (this.failure) return;
    // Transport errors may contain SDK URLs or credentials. Keep them off the wire.
    this.failure = error instanceof Error ? error : new Error('Agent bridge closed');
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(this.failure);
    }
    this.pending.clear();
  }

  private async send(frame: AgentRpcFrame): Promise<void> {
    const snapshot = snapshotAgentRpcFrame(frame);
    const sending = this.sending.then(async () => {
      if (this.failure) throw this.failure;
      await this.options.send(snapshot);
    });
    this.sending = sending.catch(() => {});
    return sending;
  }

  private async respond(frame: Extract<AgentRpcFrame, { type: 'request' }>): Promise<void> {
    let reply: AgentRpcFrame;
    try {
      const value = await this.options.handle(frame.method, frame.params);
      reply = { version: 1, type: 'reply', id: frame.id, ok: true, value: value ?? null };
    } catch (error) {
      let fault: AgentRpcFault = { message: 'Agent bridge request failed' };
      try {
        fault = parseAgentRpcFault(
          this.options.encodeError
            ? this.options.encodeError(error)
            : error instanceof RpcRemoteError
              ? error.fault
              : fault,
        );
      } catch {
        // An invalid sanitizer must not leak its original error or fault fields.
      }
      reply = { version: 1, type: 'reply', id: frame.id, ok: false, fault };
    } finally {
      this.active--;
    }
    await this.send(reply);
  }
}
