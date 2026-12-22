import type { TestContext } from 'node:test';
import type { AgentOptions } from '../../shared/contracts/model.ts';
import { guestAgent } from '../../src/sandbox-agent/guest.ts';
import { agentServices } from '../../src/sandbox-agent/services.ts';
import { AgentRpcPeer } from '../../src/sandbox-agent/peer.ts';

/** Real guest loop and host capabilities, including the production JSON boundary.
 * Process/mailbox behavior is covered separately by sandbox-agent-integration. */
export function guestRuntime(t: TestContext, options: AgentOptions) {
  const wire: string[] = [];
  const serialize = (value: unknown): unknown => {
    const json = JSON.stringify(value);
    wire.push(json);
    return JSON.parse(json) as unknown;
  };
  const services = agentServices(options);
  const guest = guestAgent(async (frame) => host.accept(serialize(frame)));
  const host = new AgentRpcPeer({
    send: async (frame) => guest.accept(serialize(frame)),
    handle: (method, value) => services.handle(host, method, value),
    encodeError: services.encodeError,
  });
  t.after(() => { host.fail(); guest.fail(); });
  return {
    wire,
    request: (method: string, value: unknown) => guest.request(method, value),
    async run() {
      try { return await host.request('run', { durable: !!options.recovery }); }
      catch (error) { throw services.unwrap(error); }
    },
  };
}
