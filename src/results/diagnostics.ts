import {
  parseResultReservation,
  type ResultReservation,
  type ResultReference,
} from '../../shared/contracts/result-outbox.ts';
import { probeResult, persistResult } from './writer.ts';

type DiagnosticWriter = {
  preflight: (reservation: ResultReservation) => Promise<void>;
  save: (reservation: ResultReservation, result: unknown) => Promise<ResultReference>;
};
const diagnosticResult = Object.freeze({
  stdout: 'LottaBots durable result storage check',
  exitCode: 0,
});

/** Verify the Workflow's restricted storage path without depending on an app callback. */
export async function verifyResultStorage(
  input: unknown,
  writer: DiagnosticWriter = { preflight: probeResult, save: persistResult },
): Promise<ResultReference> {
  try {
    const reservation = parseResultReservation(input);
    await writer.preflight(reservation);
    const reference = await writer.save(reservation, diagnosticResult);
    if (reference.id !== reservation.id || !/^[a-f0-9]{64}$/.test(reference.digest))
      throw new Error('Invalid result reference');
    return { id: reference.id, digest: reference.digest };
  } catch {
    // Neither database credentials nor capability tokens may reach Workflow logs.
    throw new Error('Durable result storage verification failed');
  }
}
