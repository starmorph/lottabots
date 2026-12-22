export type EventTrigger = {
  id: string;
  botId: string;
  routineId: string;
  eventType: string;
  enabled: boolean;
  version: number;
  createdAt: number;
  expiresAt: number;
  maxPerHour: number;
  nonce?: string;
};
export type EventDelivery = {
  id: string;
  triggerId: string;
  digest: string;
  receivedAt: number;
  status: string;
  taskId?: string;
  reason?: string;
};
export type PublicEventTrigger = Omit<EventTrigger, 'nonce'> & {
  hasSecret: boolean;
  pendingCount?: number;
  queueReason?: string;
};
