import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { withTestDeviceInventory } from '@agent-device/device-selection/inventory-gateways-fixtures';
import {
  clearRequestAbortRegistration,
  registerRequestAbort,
} from '@agent-device/host-kit/request';
import type { DoctorCheck } from '@agent-device/contracts/observability';
import { createDoctorDeadline } from './session-doctor-deadline.ts';
import { handleDoctorCommand } from './session-doctor.ts';
import { hostDiagnosticsFixture } from '../../__tests__/support/host-diagnostics-fixture.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';

const registrations: NonNullable<ReturnType<typeof registerRequestAbort>>[] = [];

function registerWithDeadline(requestId: string, inMs: number) {
  const registration = registerRequestAbort(requestId, undefined, {
    resultDeadlineMs: Date.now() + inMs,
  });
  assert.ok(registration, 'the request must register');
  registrations.push(registration);
  return registration;
}

afterEach(() => {
  for (const registration of registrations.splice(0)) clearRequestAbortRegistration(registration);
});

const never = <T>() => new Promise<T>(() => {});

test('the deadline aborts the signal it gave the work and stays spent', async () => {
  registerWithDeadline('doctor-deadline-spent', 20);
  const deadline = createDoctorDeadline('doctor-deadline-spent');
  let given: AbortSignal | undefined;

  const first = await deadline.within(async (signal) => {
    given = signal;
    return await never<string>();
  });

  assert.deepEqual(first, { kind: 'deadline' });
  assert.equal(given?.aborted, true);
  assert.equal(deadline.spent(), true);
  let started = false;
  const later = await deadline.within(async () => {
    started = true;
    return 'late';
  });
  assert.deepEqual(later, { kind: 'deadline' });
  assert.equal(started, false, 'a step after the deadline must not start');
});

test('work does not start once the cutoff has passed', async () => {
  registerWithDeadline('doctor-deadline-past', -1);
  const deadline = createDoctorDeadline('doctor-deadline-past');
  let started = false;

  const outcome = await deadline.within(async () => {
    started = true;
    return 'late';
  });

  assert.deepEqual(outcome, { kind: 'deadline' });
  assert.equal(started, false);
  assert.equal(deadline.spent(), true);
});

test('a settlement that lands after the cutoff counts as the deadline', async () => {
  registerWithDeadline('doctor-deadline-late-settle', 10);
  const deadline = createDoctorDeadline('doctor-deadline-late-settle');
  let given: AbortSignal | undefined;

  // The work holds the thread past the cutoff, so it settles before the deadline timer can run.
  const outcome = await deadline.within(async (signal) => {
    given = signal;
    const until = Date.now() + 30;
    while (Date.now() < until);
    return 'late';
  });

  assert.deepEqual(outcome, { kind: 'deadline' });
  assert.equal(given?.aborted, true);
  assert.equal(deadline.spent(), true);
});

test('a canceled request rejects the wait at once with its reason, before the deadline timer', async () => {
  const registration = registerWithDeadline('doctor-deadline-cancel', 60_000);
  const deadline = createDoctorDeadline('doctor-deadline-cancel');
  const reason = new Error('request canceled');

  const waiting = deadline.within(async () => await never<string>());
  registration.controller.abort(reason);

  await assert.rejects(waiting, (error) => error === reason);
  assert.equal(deadline.spent(), false);
  assert.throws(
    () => deadline.throwIfCanceled(),
    (error) => error === reason,
  );
});

test('doctor answers at its deadline without waiting for a toolchain check that never settles', async () => {
  const requestId = 'doctor-deadline-whole-result';
  registerWithDeadline(requestId, 50);
  const toolchainCheck = async () => await never<undefined>();

  const response = await withTestDeviceInventory(
    {
      local: async (request) =>
        request.platform === 'android'
          ? [{ platform: 'android', id: 'emulator-5554', name: 'Pixel', kind: 'emulator' }]
          : [],
    },
    async () =>
      await handleDoctorCommand({
        // No PATH, so the agent-device PATH probe spends none of the 50 ms budget.
        host: createTestHostEnvironment({ env: {} }),
        req: {
          token: 't',
          session: 'default',
          command: 'doctor',
          positionals: [],
          flags: { platform: 'android' },
          meta: { requestId },
        },
        sessionName: 'default',
        sessionStore: makeSessionStore('agent-device-doctor-deadline-'),
        hostDiagnostics: hostDiagnosticsFixture({ toolchainCheck }),
      }),
  );

  assert.ok(response?.ok);
  const checks = (response.data as { checks?: DoctorCheck[] }).checks ?? [];
  assert.equal(checks.find((check) => check.id === 'device')?.status, 'pass');
  assert.equal(
    checks.find((check) => check.id === 'toolchain'),
    undefined,
  );
});

test('work queued before the deadline does not start at the cutoff', async () => {
  const id = 'doctor-queued';
  registerWithDeadline(id, 10_000);
  const deadline = createDoctorDeadline(id);
  const work = vi.fn(async () => 'late');
  const waiting = deadline.within(work);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline.atMs!);
  try {
    assert.deepEqual(await waiting, { kind: 'deadline' });
    assert.equal(work.mock.calls.length, 0);
  } finally {
    clock.mockRestore();
  }
});

test('a nested expiry stays spent when the outer read rejects after a clock rollback', async () => {
  const id = 'doctor-nested';
  registerWithDeadline(id, 10_000);
  const deadline = createDoctorDeadline(id);
  const outcome = await deadline.within(async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline.atMs!);
    try {
      assert.deepEqual(await deadline.within(async () => 'late'), { kind: 'deadline' });
    } finally {
      clock.mockRestore();
    }
    throw new Error('nested read expired');
  });
  assert.deepEqual(outcome, { kind: 'deadline' });
});
