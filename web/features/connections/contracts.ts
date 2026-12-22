import type {GitAccess,GitHubSelection,GitHubAccessPolicy,GitHubAccessUpdate} from '../../../shared/contracts/github.ts'
/** Public, credential-free metadata. OAuth credentials never enter this contract. */
export type ConnectionStatus = 'not_connected' | 'connecting' | 'connected' | 'reconnect_required' | 'unsupported_auth' | 'error'
export type AuthProfile = 'none' | 'oauth' | 'api-key'
export type ConnectionAvailability = 'available' | 'setup_required' | 'coming_soon'
export interface ConnectionDefinition { availability?:ConnectionAvailability; statusMessage?:string; id: string; name: string; endpoint?: string; authProfiles: string[] }
export interface ConnectionPlugin { availability?:ConnectionAvailability; statusMessage?:string; id: string; name: string; description: string; installed: boolean; connections: ConnectionDefinition[] }
export interface ConnectionTool { name: string; description?: string; effect: 'read' | 'write'; inputSchema?: unknown }
export interface BotGrant { githubAccessSource?:'shared'|'custom'; repositoryIds?:number[];gitAccess?:GitAccess; botId: string; tools: string[]; allowWrites: boolean }
export interface WorkspaceConnection {
  version: number; githubSharedAccess?: GitHubAccessPolicy;
  botId?:string
  definitionId?:string;repositoryIds?:number[]
  clientRegistration?: 'managed' | 'public'
  id: string; pluginId: string; name: string; endpoint: string; authProfile: string
  status: ConnectionStatus; statusMessage?: string; unattended: boolean
  tools: ConnectionTool[]; grants: BotGrant[]; authorizationOrigin?: string
}
export interface ConnectionsSnapshot { plugins: ConnectionPlugin[]; connections: WorkspaceConnection[] }
export interface ConnectionBot { id: string; name: string }
export interface CreateConnectionInput { pluginId: string; definitionId: string; name?: string; endpoint?: string; authProfile: AuthProfile; trusted: true }
export interface ConnectInput { clientId?: string; apiKey?: string; trustedAuthorizationOrigins?: string[] }
export interface ConnectionsActions {
  saveGithubAccess:(id:string,input:GitHubAccessUpdate)=>Promise<void>
  repositories:(id:string)=>Promise<GitHubSelection>
  saveRepositories:(id:string,ids:number[])=>Promise<void>
  refresh: () => Promise<void>
  install: (pluginId: string) => Promise<void>
  create: (input: CreateConnectionInput) => Promise<WorkspaceConnection>
  connect: (connectionId: string, input: ConnectInput) => Promise<void>
  check: (connectionId: string) => Promise<void>
  disconnect: (connectionId: string) => Promise<void>
  saveGrant: (connectionId: string, grant: BotGrant) => Promise<void>
}
export type ConnectionSetupTarget = { pluginId: string; definitionId: string; connectionId?: string }
export interface ConnectionsViewProps {
  slack?: {linked:boolean;configured:boolean;loading:boolean;error:boolean}
  setupTarget?: ConnectionSetupTarget
  bots: ConnectionBot[]; data: ConnectionsSnapshot; actions: ConnectionsActions
  loading?: boolean; loadError?: string; onClose?: () => void
  /** Rendered inside Settings: no own header, padding or scroll container. */
  embedded?: boolean
}
export interface ConnectionsPanelProps { setupTarget?: ConnectionSetupTarget; bots: ConnectionBot[]; onClose?: () => void; onAuthRequired?: () => void; embedded?: boolean }
export class ConnectionActionError extends Error {
  code?: string
  authorizationOrigin?: string
  constructor(message: string, code?: string, authorizationOrigin?: string) { super(message); this.name = 'ConnectionActionError'; this.code = code; this.authorizationOrigin = authorizationOrigin }
}
