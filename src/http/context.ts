import type { IncomingMessage } from 'node:http';
import type { ConnectionService } from '../connections/service.ts';
import type { createDesktopRelay } from '../desktop-relay.ts';
import type { Lab } from '../lab.ts';
import type { OperatorSession, RuntimeConfig, RuntimeDeps } from '../runtime-types.ts';
import type { Store } from '../store.ts';
export type ConnectorFlow = OperatorSession & {
  sessionId: string;
  sessionExpiresAt: number;
  connectionId: string;
};
export type RouteContext = {
  submissions: ReturnType<typeof import('./secret-submission.ts').secretSubmissions>;
  lab: Lab;
  store: Store;
  config: RuntimeConfig;
  deps: RuntimeDeps;
  connections: ConnectionService;
  owned: <T>(fn: () => T | Promise<T>) => Promise<T>;
  requestData: (req: IncomingMessage, limit?: number) => Promise<Record<string, unknown>>;
  requireMembership: () => Promise<unknown>;
  connectorFlows: Map<string, ConnectorFlow>;
  flowCookie: (value: string, clear?: boolean) => string;
  desktopRelay: ReturnType<typeof createDesktopRelay> | undefined;
};
