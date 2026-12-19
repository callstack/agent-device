import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { withTestDeviceInventory } from '@agent-device/device-selection/inventory-gateways-fixtures';
import {
  clearRequestAbortRegistration,
  registerRequestAbort,
} from '@agent-device/host-kit/request';
import type { DoctorCheck } from '@agent-device/contracts/observability';
import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import { appendDeviceInventoryCheck } from './session-doctor-device.ts';
import { createDoctorDeadline } from './session-doctor-deadline.ts';
import { handleDoctorCommand } from './session-doctor.ts';
import { hostDiagnosticsFixture } from '../../__tests__/support/host-diagnostics-fixture.ts';
import { daemonPlatformServicesFixture } from '../../__tests__/support/platform-services-fixture.ts';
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
  vi.useRealTimers();
  for (const registration of registrations.splice(0)) clearRequestAbortRegistration(registration);
});

const never = <T>() => new Promise<T>(() => {});

test('one timer stops parallel and nested reads even if they ignore the signal', async () => {
  vi.useFakeTimers();
  registerWithDeadline('doctor-deadline-spent', 20);
  const deadline = createDoctorDeadline('doctor-deadline-spent');
  const read = vi.fn(async (_signal: AbortSignal) => await never<string>());
  const nested = deadline.within(() => deadline.within(read));
  const parallel = deadline.within(read);
  await vi.advanceTimersByTimeAsync(19);
  assert.equal(vi.getTimerCount(), 1);
  assert.deepEqual(read.mock.calls, [[deadline.signal], [deadline.signal]]);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(await parallel, { kind: 'deadline' });
  assert.deepEqual(await nested, { kind: 'deadline' });
  assert.equal(deadline.signal.aborted, true);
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

test.each(['success', 'failure'])('late %s is discarded before the timer runs', async (kind) => {
  vi.useFakeTimers();
  registerWithDeadline('doctor-late', 10);
  const deadline = createDoctorDeadline('doctor-late');
  const outcome = await deadline.within(async () => {
    vi.setSystemTime(deadline.atMs!);
    if (kind === 'failure') throw new Error('late error');
    return 'late';
  });
  assert.deepEqual(outcome, { kind: 'deadline' });
  assert.equal(deadline.signal.aborted, true);
  deadline.close();
});

test('a failed check leaves time for another check and closing releases the timer', async () => {
  vi.useFakeTimers();
  registerWithDeadline('doctor-failure', 100);
  const deadline = createDoctorDeadline('doctor-failure');
  const failure = new Error('read failed');
  await assert.rejects(
    deadline.within(async () => {
      throw failure;
    }),
    (error) => error === failure,
  );
  assert.deepEqual(await deadline.within(async () => 1), { kind: 'settled', value: 1 });
  deadline.close();
  assert.equal(vi.getTimerCount(), 0);
});

test('caller cancellation wins when the cutoff has fired before the waiter resumes', async () => {
  vi.useFakeTimers();
  const registration = registerWithDeadline('doctor-both', 10);
  const deadline = createDoctorDeadline('doctor-both');
  const waiting = deadline.within(never);
  await Promise.resolve();
  vi.advanceTimersByTime(10);
  assert.equal(deadline.spent(), true);
  const reason = new Error('canceled');
  registration.controller.abort(reason);
  await assert.rejects(waiting, (error) => error === reason);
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
  vi.useFakeTimers();
  registerWithDeadline(requestId, 50);
  const started = Promise.withResolvers<AbortSignal | undefined>();
  const toolchainCheck: ReturnType<typeof hostDiagnosticsFixture>['toolchainCheck'] = async (
    _,
    context,
  ) => {
    started.resolve(context.signal);
    return await never<undefined>();
  };

  const pending = withTestDeviceInventory(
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
        platformServices: daemonPlatformServicesFixture(),
      }),
  );

  const signal = await started.promise;
  assert.equal(signal?.aborted, false);
  await vi.advanceTimersByTimeAsync(50);
  const response = await pending;
  assert.equal(signal?.aborted, true);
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

test.each(['clock', 'timer'])(
  'the sweep distinguishes a refusal from reads stopped by the %s',
  async (expiry) => {
    vi.useFakeTimers();
    const id = 'doctor-sweep-refusal';
    registerWithDeadline(id, 50);
    const deadline = createDoctorDeadline(id);
    const checks: DoctorCheck[] = [];
    const release = Promise.withResolvers<void>();
    await withTestDeviceInventory(
      {
        local: async ({ platform }) => {
          if (platform === 'android') {
            return [{ platform, id: 'emulator-5554', name: 'Pixel', kind: 'emulator' }];
          }
          await release.promise;
          if (platform === 'vega') throw new AppError('INVALID_ARGS', 'Invalid Vega selector');
          if (platform === 'apple') throw createRequestCanceledError();
          return await never<never>();
        },
      },
      async () => {
        const req = { token: 't', session: 'default', command: 'doctor', positionals: [] };
        const pending = appendDeviceInventoryCheck(checks, req, undefined, {}, deadline);
        await vi.advanceTimersByTimeAsync(0);
        if (expiry === 'timer') vi.advanceTimersByTime(50);
        else vi.setSystemTime(deadline.atMs!);
        release.resolve();
        await pending;
      },
    );
    assert.deepEqual(checks.find((row) => row.id === 'device-vega')?.evidence, {
      platform: 'vega',
      code: 'INVALID_ARGS',
    });
    assert.equal(
      checks.find((row) => row.id === 'device-apple')?.evidence?.reason,
      'doctor_inventory_deadline_exceeded',
    );
  },
);
