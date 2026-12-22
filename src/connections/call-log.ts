export type ConnectorCallLog = {
  taskId: string;
  callId: string;
  connectionId: string;
  definitionId: string;
  toolName: string;
  /** failed: sent, and definitely changed nothing (a read, or a 4xx rejection). */
  outcome: 'completed' | 'not_sent' | 'failed' | 'unconfirmed';
  code?: string;
  /** Milliseconds from the start of execution to each step that was reached. */
  steps: Partial<Record<'clientReady' | 'sent' | 'responded', number>>;
  totalMs: number;
};

/** One line per connector call so a slow or failed step can be located. It
 * carries identifiers and timings only: never arguments, results or tokens. */
export function logConnectorCall(entry: ConnectorCallLog): void {
  try {
    console.info(JSON.stringify({ event: 'connector-call', ...entry }));
  } catch {
    // Diagnostics never change the call's outcome.
  }
}
