import type { webSearch } from './web/search.ts';
import type { IncomingMessage } from 'node:http';
import type { Authorization, BotRecord, TaskRecord } from '../shared/contracts/entities.ts';
import type { ConnectionService } from './connections/service.ts';
import type { createOidcIdentity } from './identity/oidc.ts';
import type { RoutineService } from './routines/service.ts';
import type { readWebpage } from './web/read-page.ts';

export type OperatorSession = {
  id: string;
  expiresAt: number;
  userId?: string;
  workspaceId?: string;
  authorizationVersion?: number;
};
export type RuntimeConfig = {
  port: number;
  seconds: number;
  publicUrl: string;
  bridgeSecret: string;
  slack?: import('./slack/config.ts').SlackConfig;
  renderFailureWebhook?: import('./triggers/render-failure.ts').RenderFailureConfig;
  gatewayClientSecret?: string;
  agentConfigured: boolean;
  appUrl?: string;
  password?: string;
  hosted?: boolean;
  multiUser?: boolean;
  teamKeys?: boolean;
  teamService?: import('./installation/client.ts').TeamClient;
  managedReadiness?: boolean;
  secureCookies?: boolean;
  executionEnabled?: boolean;
  ownerControlsTasks?: boolean;
  workflowSetup?: ReturnType<typeof import('./installation/workflow-setup.ts').createWorkflowSetup>;
  agentPrewarmEnabled?: boolean;
  routinesEnabled?: boolean;
  durableResultStorage?: boolean;
  tenantScope?: Authorization;
  modelProvider?: string;
  modelDirectories?: import('../shared/contracts/model-directory.ts').ModelDirectories;
  modelDirectory?: import('../shared/contracts/model-directory.ts').ModelDirectory;
  model?: string;
  oidc?: {
    issuer: string;
    clientId: string;
    clientSecret?: string;
    allowedSubject?: string;
    redirectUri: string;
  };
  renderOkta?: { clientId: string; selfService?: boolean } | null;
};
export type RuntimeDeps = {
  /** Runs in the requesting workspace transaction; writes only owner-review drafts. */
  multiplayerTools?: {
    execute: (context: {
      taskId: string;
      botId: string;
      name: string;
      args: Record<string, unknown>;
      callId: string;
    }) => Promise<unknown>;
  };
  authorizeMultiplayerExecution?: (bot: BotRecord, task?: TaskRecord) => Promise<void>;
  artifactSharing?: import('./artifact-sharing/sharing.ts').ArtifactSharing;
  notificationTransport?: import('./notifications/transport.ts').NotificationTransport;
  dispatch: (name: string, ...args: unknown[]) => Promise<string>;
  terminate: (id: string) => Promise<unknown>;
  workflowStatus?: (id: string) => Promise<{
    id: string;
    status: 'pending' | 'running' | 'paused' | 'succeeded' | 'failed' | 'canceled' | 'unknown';
  }>;
  assertMembership?: () => Promise<unknown>;
  /** Revalidate the session and its tenant membership immediately before sending. */
  authenticateProgress?: (
    request: IncomingMessage,
    includeCompany: boolean,
  ) => Promise<(OperatorSession & { companyId?: string }) | null>;
  authenticate?: (
    request: IncomingMessage,
  ) => OperatorSession | null | Promise<OperatorSession | null>;
  credentialClient?: () => import('./credentials/client.ts').CredentialClient;
  vaultCipher?: import('./vault/cipher.ts').VaultCipher | null;
  connections?: Partial<ConstructorParameters<typeof ConnectionService>[0]>;
  identity?: Partial<Parameters<typeof createOidcIdentity>[0]>;
  routineNow?: () => number;
  reminderNow?: () => number;
  routineBudgetPolicy?: NonNullable<
    ConstructorParameters<typeof RoutineService>[1]
  >['budgetPolicy'];
  routineBudgetQuote?: NonNullable<ConstructorParameters<typeof RoutineService>[1]>['budgetQuote'];
  webSearch?: Parameters<typeof webSearch>[1];
  webRead?: Parameters<typeof readWebpage>[1];
};
export type RuntimeHandle = {
  server: import('node:http').Server;
  lab: { reconcile(): Promise<void> };
  isReady(): boolean;
  activate(): void;
  close(): Promise<void>;
};
export type WorkspaceApp = RuntimeHandle & {
  lab: import('./lab.ts').Lab;
  connections: ConnectionService;
  endSession(id: string): Promise<void>;
  identity: ReturnType<typeof createOidcIdentity> | null;
};
