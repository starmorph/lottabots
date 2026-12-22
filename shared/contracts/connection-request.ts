export type ConnectionSetupRequest = {
  id: string;
  botId: string;
  connectionId?: string;
  pluginId: string;
  definitionId: string;
  label: string;
  reason: string;
  status: 'pending' | 'completed' | 'dismissed';
  createdAt: number;
};
