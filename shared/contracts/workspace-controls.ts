import type { ActionPolicy, ActionRequest } from './action-review.ts';
import type { ConnectionSetupRequest } from './connection-request.ts';
import type { PublicEventTrigger } from './event-trigger.ts';

export type WorkspaceControls = {
  policy: ActionPolicy;
  approvals: ActionRequest[];
  connections: ConnectionSetupRequest[];
  triggers: PublicEventTrigger[];
  eventRoutines: { id: string; name: string; enabled: boolean }[];
};
