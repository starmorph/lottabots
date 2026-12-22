import type { SandboxesClient } from '@renderinc/sdk';

type Exec = SandboxesClient['exec'];
type Execution = Awaited<ReturnType<Exec>>;
export type ExecEvent = Execution extends AsyncIterable<infer Event> ? Event : never;

// Both guest transports stream events. They never collect the SDK's buffered result.
export type StreamClient = Pick<SandboxesClient, 'upload'> & {
  exec(...args: Parameters<Exec>): Promise<AsyncIterable<ExecEvent>>;
};
