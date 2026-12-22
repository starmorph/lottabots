/** Public decision only; checkpoints, credentials, and tool results remain private. */
export type RecoveryDecision = {
  state: 'not-interrupted' | 'candidate' | 'blocked' | 'ineligible' | 'unavailable' | 'resumable';
  canResume: boolean;
  reason: string;
};
