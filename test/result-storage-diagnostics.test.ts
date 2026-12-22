import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { verifyResultStorage } from '../src/results/diagnostics.ts';
import type { ResultReservation } from '../shared/contracts/result-outbox.ts';

const reservation: ResultReservation = { version: 1, id: randomUUID(), token: 'a'.repeat(64) };
const expected = { stdout: "LottaBots durable result storage check", exitCode: 0 };

void test('storage verification probes before saving the same fixed result on repeated invocations', async () => {
  const calls: string[] = [],
    payloads: string[] = [];
  const writer = {
    preflight: async (value: ResultReservation) => {
      assert.deepEqual(value, reservation);
      calls.push('probe');
    },
    save: async (value: ResultReservation, payload: unknown) => {
      assert.deepEqual(value, reservation);
      assert.deepEqual(payload, expected);
      calls.push('save');
      const data = JSON.stringify(payload);
      payloads.push(data);
      return { id: value.id, digest: createHash('sha256').update(data).digest('hex') };
    },
  };
  const input = { ...reservation, sql: 'DROP TABLE tasks', stdout: 'SECRET caller output' };
  const first = await verifyResultStorage(input, writer);
  assert.deepEqual(await verifyResultStorage(input, writer), first);
  assert.deepEqual(calls, ['probe', 'save', 'probe', 'save']);
  assert.equal(payloads[0], payloads[1]);
  assert.deepEqual(Object.keys(first).sort(), ['digest', 'id']);
  assert.doesNotMatch(JSON.stringify(first), /SECRET|DROP|token/);
});

void test('invalid reservations never reach the storage writer', async () => {
  const writer = {
    preflight: async () => {
      assert.fail('Must validate first');
    },
    save: async () => {
      assert.fail('Must validate first');
    },
  };
  for (const input of [
    null,
    {},
    { ...reservation, token: 'invalid' },
    { ...reservation, version: 2 },
    { ...reservation, id: 'not-an-id' },
  ])
    await assert.rejects(
      verifyResultStorage(input, writer),
      /Durable result storage verification failed/,
    );
});

for (const failingPhase of ['probe', 'save'] as const) {
  void test(`storage verification redacts ${failingPhase} failure details`, async () => {
    let saves = 0;
    const writer = {
      preflight: async () => {
        if (failingPhase === 'probe') throw Error('SECRET postgres://user:password@host');
      },
      save: async () => {
        saves++;
        throw Error('SECRET storage payload');
      },
    };
    await assert.rejects(verifyResultStorage(reservation, writer), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'Durable result storage verification failed');
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(error.stack ?? '', /SECRET|postgres|password/);
      return true;
    });
    assert.equal(saves, failingPhase === 'probe' ? 0 : 1);
  });
}

void test('verification rejects a mismatched or malformed returned receipt without exposing it', async () => {
  for (const reference of [
    { id: randomUUID(), digest: 'f'.repeat(64) },
    { id: reservation.id, digest: 'SECRET' },
  ]) {
    await assert.rejects(
      verifyResultStorage(reservation, {
        preflight: async () => {},
        save: async () => reference,
      }),
      /Durable result storage verification failed/,
    );
  }
});
