import { privateDatabaseName } from '../installation/database-name.ts';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import { record } from '../../shared/contracts/validation.ts';
import {
  encodeResult,
  parseResultReservation,
  type ResultReservation,
  type ResultReference,
} from '../../shared/contracts/result-outbox.ts';
import { resultIdentifier } from './schema.ts';
import { resultWriterDatabase } from './writer-database.ts';
import {
  ArtifactStorageError,
  artifactObjectsFromEnv,
  type ArtifactObjects,
} from '../storage/artifact-objects.ts';
import { externalizeResult, probeResultObjects } from './file-objects.ts';

export type ResultWriterOptions = {
  objects?: ArtifactObjects;
  databaseUrl?: string;
  schema?: string;
  wait?: (ms: number) => Promise<unknown>;
};
export class ResultStorageError extends Error {
  readonly retryable: boolean;
  /** Sanitized cause for operator logs: a fixed label or a database error code, never values. */
  readonly reason: string;
  constructor(retryable: boolean, reason = 'unknown') {
    super('Durable result storage could not be confirmed');
    this.name = 'ResultStorageError';
    this.retryable = retryable;
    this.reason = reason;
  }
}
/** A database or network error code, or the error class, safe to log. */
export function storageErrorCode(error: unknown): string {
  if (error instanceof ArtifactStorageError && error.httpStatus) return `http_${error.httpStatus}`;
  const code = record(error).code;
  if (typeof code === 'string' && /^[A-Za-z0-9_]{2,40}$/.test(code)) return code;
  const name = error instanceof Error ? error.name : '';
  return /^[A-Za-z]{1,40}$/.test(name) ? name : 'unknown';
}
/** Parse explicitly so query parameters cannot override the verified host or TLS settings. */
export function resultDatabaseConfig(value: string): pg.ClientConfig {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const loopback =
      host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !host ||
      !url.username ||
      !url.pathname.slice(1) ||
      url.hash ||
      [...url.searchParams.keys()].some((key) => key !== 'sslmode') ||
      url.searchParams.getAll('sslmode').length > 1 ||
      (!loopback && url.searchParams.get('sslmode') !== 'verify-full')
    )
      throw new ResultStorageError(false, 'database_url_rejected');
    return {
      host,
      port: url.port ? Number(url.port) : 5432,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: decodeURIComponent(url.pathname.slice(1)),
      ssl:
        !loopback || url.searchParams.get('sslmode') === 'verify-full'
          ? { rejectUnauthorized: true }
          : false,
    };
  } catch {
    throw new ResultStorageError(false, 'database_url_rejected');
  }
}
function transient(error: unknown): boolean {
  const code = record(error).code;
  // node-postgres reports a dropped socket / read timeout without SQLSTATE.
  if (
    error instanceof Error &&
    [
      'Connection terminated unexpectedly',
      'Connection terminated',
      'Query read timeout',
      'timeout expired',
      'Connection terminated due to connection timeout',
      'timeout exceeded when trying to connect',
    ].includes(error.message)
  )
    return true;
  return (
    typeof code === 'string' &&
    (code.startsWith('08') ||
      [
        '40001',
        '40P01',
        '57P01',
        '57P02',
        '57P03',
        '57014',
        '53300',
        '53400',
        'ECONNRESET',
        'ECONNREFUSED',
        'ETIMEDOUT',
        'EPIPE',
        'ENETUNREACH',
        'EAI_AGAIN',
      ].includes(code))
  );
}
export function privateWriterConfig(env = process.env): pg.ClientConfig {
  const host = env.RESULT_PRIVATE_HOST,
    password = env.WRITER_PASSWORD;
  // Only generated, single-label Render private DNS names qualify. External URLs
  // continue to require explicit verify-full and certificate verification.
  if (!host || !/^dpg-[a-z0-9-]+$/.test(host) || !password || password.length < 32)
    throw new ResultStorageError(false, 'database_url_missing');
  return { host, port: 5432, user: 'bots_writer', database: privateDatabaseName(env), password };
}
export async function sendResultDatabase(
  reservation: ResultReservation,
  payload: string | undefined,
  options: ResultWriterOptions,
  channel: 'result' | 'recovery' = 'result',
): Promise<string | null> {
  const value = parseResultReservation(reservation);
  const databaseUrl = options.databaseUrl ?? process.env.RESULT_DATABASE_URL;
  const database =
    databaseUrl === undefined ? privateWriterConfig() : resultDatabaseConfig(databaseUrl);
  if (channel === 'recovery' && value.version !== 1)
    throw new ResultStorageError(false, 'unsupported_version');
  const external = channel === 'result' && value.version === 2;
  const prefix =
    channel === 'recovery' ? 'recovery_payload' : external ? 'result_outbox_v2' : 'result_outbox';
  const capability = [
    value.id,
    value.token,
    value.workspaceId ?? null,
    ...(external ? [value.fileStorageLocation] : []),
  ];
  const schema = resultIdentifier(options.schema ?? process.env.RESULT_DATABASE_SCHEMA ?? 'public');
  for (let attempt = 0; ; attempt++) {
    try {
      const client = resultWriterDatabase(database);
      if (!client) throw new ResultStorageError(true, 'database_client_unavailable');
      if (payload === undefined) {
        const response = await client.query<{ ready: boolean }>(
          `SELECT ${schema}.${prefix}_probe($1,$2,$3${external ? ',$4' : ''}) AS ready`,
          capability,
        );
        if (response.rows[0]?.ready !== true)
          throw new ResultStorageError(false, 'probe_not_ready');
        return null;
      }
      const response = await client.query<{ digest: string }>(
        `SELECT ${schema}.${prefix}_put($1,$2,$3,$4${external ? ',$5' : ''}) AS digest`,
        [...capability, payload],
      );
      const digest = response.rows[0]?.digest;
      if (digest !== createHash('sha256').update(payload).digest('hex'))
        throw new ResultStorageError(false, 'digest_mismatch');
      return digest;
    } catch (error) {
      const retryable = error instanceof ResultStorageError ? error.retryable : transient(error);
      if (!retryable || attempt >= 2)
        throw new ResultStorageError(
          retryable,
          error instanceof ResultStorageError
            ? error.reason
            : `database_${retryable ? 'unavailable' : 'rejected'}:${storageErrorCode(error)}`,
        );
    }
    await (options.wait ?? sleep)(250 * 2 ** attempt);
  }
}
/** Probe capability and private DB availability before starting the command. */
export async function probeResult(
  reservation: ResultReservation,
  options: ResultWriterOptions = {},
): Promise<void> {
  await sendResultDatabase(reservation, undefined, options);
  if (reservation.version === 2) {
    try {
      await probeResultObjects(reservation, options.objects ?? artifactObjectsFromEnv());
    } catch (error) {
      throw new ResultStorageError(false, `file_storage:${storageErrorCode(error)}`);
    }
  }
}
/** Encode once; only an immutable database write can be retried, never execution. */
export async function persistResult(
  reservation: ResultReservation,
  result: unknown,
  options: ResultWriterOptions = {},
): Promise<ResultReference> {
  const value = parseResultReservation(reservation);
  let payload: string;
  if (value.version === 2) {
    // Recheck the pinned capability before upload. Only database delivery below retries.
    await sendResultDatabase(value, undefined, options);
    try {
      payload = await externalizeResult(value, result, options.objects ?? artifactObjectsFromEnv());
    } catch (error) {
      throw new ResultStorageError(false, `file_storage:${storageErrorCode(error)}`);
    }
  } else payload = encodeResult(result);
  const digest = await sendResultDatabase(reservation, payload, options);
  if (digest === null) throw new ResultStorageError(false);
  return { id: reservation.id, digest };
}
