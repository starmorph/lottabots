import { encodeRecoveryPayload } from '../../shared/contracts/recovery-payload.ts';
import type { ResultReservation, ResultReference } from '../../shared/contracts/result-outbox.ts';
import { sendResultDatabase, ResultStorageError, type ResultWriterOptions } from './writer.ts';

export async function probeRecoveryPayload(
  reservation: ResultReservation,
  options: ResultWriterOptions = {},
): Promise<void> {
  await sendResultDatabase(reservation, undefined, options, 'recovery');
}
/** Only the immutable private database write retries; command/model execution never does. */
export async function persistRecoveryPayload(
  reservation: ResultReservation,
  payload: unknown,
  options: ResultWriterOptions = {},
): Promise<ResultReference> {
  const encoded = encodeRecoveryPayload(payload);
  const digest = await sendResultDatabase(reservation, encoded, options, 'recovery');
  if (digest === null) throw new ResultStorageError(false);
  return { id: reservation.id, digest };
}
