import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import {
  withTestDeviceInventory,
  withTestDeviceInventoryProvider as withDeviceInventoryProvider,
} from '@agent-device/device-selection/inventory-gateways-fixtures';
import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import type { DeviceInventoryRequest } from '@agent-device/contracts/device';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { attachAdbFailureHint } from '@agent-device/platform-android/mechanics';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import { withLocalSocket } from '../../../core/daemon-policy.ts';
import {
  appendDeviceInventoryCheck,
  createDoctorLocalInventory,
  isDoctorInventoryDeadlineError,
  resolveSolePhysicalIosDoctorDevice,
} from '../session-doctor-device.ts';
import { appendDoctorCheck } from '../session-doctor-output.ts';
import { createDoctorDeadline } from '../session-doctor-deadline.ts';
import {
  clearRequestAbortRegistration,
  registerRequestAbort,
  withRequestProgressSink,
} from '@agent-device/host-kit/request';
import type { RequestProgressEvent } from '@agent-device/contracts/progress';
import type { DoctorCheck } from '@agent-device/contracts/observability';

const BOOTED_IOS_SIMULATOR: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'SIM-UDID-1',
  name: 'iPhone 16',
  kind: 'simulator',
  booted: true,
};

// Issue #1079 repro: a wedged adb makes `adb devices -l` time out during the
// unscoped doctor inventory sweep. The Android listing routes that failure
// through the adb classifier, and doctor must surface the classified hint on
// the device-android check instead of the generic toolchain fallback.
test('doctor android inventory timeout surfaces the wedged-adb-server hint', async () => {
  const checks: DoctorCheck[] = [];
  const req = { token: 't', session: 'default', command: 'doctor' } as DaemonRequest;

  await withDeviceInventoryProvider(
    async (request) => {
      if (request.platform === 'android') {
        // Same classified error listAndroidDeviceEntries throws when the
        // exec layer times out an adb invocation.
        throw attachAdbFailureHint(
          new AppError('COMMAND_FAILED', 'adb timed out after 10000ms', {
            cmd: 'adb',
            args: ['devices', '-l'],
            stdout: '',
            stderr: '',
            exitCode: -1,
            timeoutMs: 10000,
          }),
        );
      }
      if (request.platform === 'apple') return [BOOTED_IOS_SIMULATOR];
      return [];
    },
    async () => {
      await appendDeviceInventoryCheck(
        checks,
        req,
        undefined,
        process.env,
        createDoctorDeadline(undefined),
      );
    },
  );

  const deviceCheck = checks.find((check) => check.id === 'device');
  assert.equal(deviceCheck?.status, 'pass');

  const androidCheck = checks.find((check) => check.id === 'device-android');
  assert.equal(androidCheck?.status, 'warn');
  assert.match(androidCheck?.summary ?? '', /Android device inventory could not be read/);
  assert.match(androidCheck?.summary ?? '', /timed out after 10000ms/);
  assert.match(androidCheck?.hint ?? '', /adb kill-server && adb start-server/);
});

test.each([{}, { platform: 'android' }] as const)(
  'doctor with %j does not ask for app simulators',
  async (flags) => {
    const requests: DeviceInventoryRequest[] = [];
    const req = { token: 't', session: 'default', command: 'doctor', positionals: [], flags };

    await withTestDeviceInventory(
      {
        local: async (request) => {
          requests.push(request);
          return [];
        },
      },
      async () =>
        await withLocalSocket(
          async () =>
            await appendDeviceInventoryCheck(
              [],
              req,
              undefined,
              process.env,
              createDoctorDeadline(undefined),
            ),
        ),
    );

    assert.ok(requests.length > 0);
    for (const request of requests) assert.equal('includeAppSimulators' in request, false);
  },
);

test('doctor unscoped sweep skips an optional family whose plugin is not installed', async () => {
  // The typed plugin-not-installed outcome means the user did not install that family, which an
  // unscoped sweep reports as nothing — the same silence unscoped `devices` keeps. A real probe
  // failure on another family still surfaces as its own warn row.
  const checks: DoctorCheck[] = [];
  const req = { token: 't', session: 'default', command: 'doctor' } as DaemonRequest;

  await withDeviceInventoryProvider(
    async (request) => {
      if (request.platform === 'vega') {
        throw new AppError(
          'UNSUPPORTED_PLATFORM',
          'Vega platform requires the @agent-device/vega plugin.',
          {
            reason: 'plugin-not-installed',
            family: 'vega',
            package: '@agent-device/vega',
          },
        );
      }
      if (request.platform === 'apple') return [BOOTED_IOS_SIMULATOR];
      return [];
    },
    async () => {
      await appendDeviceInventoryCheck(
        checks,
        req,
        undefined,
        process.env,
        createDoctorDeadline(undefined),
      );
    },
  );

  assert.equal(checks.find((check) => check.id === 'device')?.status, 'pass');
  assert.equal(
    checks.find((check) => check.id === 'device-vega'),
    undefined,
  );
});

test('doctor reads every platform inventory concurrently and keeps platform order', async () => {
  const req = { token: 't', session: 'default', command: 'doctor' } as DaemonRequest;
  let markAppleStarted!: () => void;
  const appleStarted = new Promise<void>((resolve) => {
    markAppleStarted = resolve;
  });
  const checks: DoctorCheck[] = [];

  const inventory = await withDeviceInventoryProvider(
    async (request) => {
      if (request.platform === 'android') {
        // Android is read first and fails only once the Apple read has started, which a serial
        // sweep never reaches.
        await appleStarted;
        throw new AppError('COMMAND_FAILED', 'adb is missing');
      }
      if (request.platform === 'apple') {
        markAppleStarted();
        return [BOOTED_IOS_SIMULATOR];
      }
      return [];
    },
    async () =>
      await appendDeviceInventoryCheck(
        checks,
        req,
        undefined,
        process.env,
        createDoctorDeadline(undefined),
      ),
  );

  assert.deepEqual(
    inventory?.devices.map((device) => device.id),
    [BOOTED_IOS_SIMULATOR.id],
  );
  assert.equal(checks.find((check) => check.id === 'device-android')?.status, 'warn');
});

test('doctor inventory names as host devices only the platforms this host discovered', async () => {
  const androidEmulator: DeviceInfo = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  };
  const req = { token: 't', session: 'default', command: 'doctor' } as DaemonRequest;

  const inventory = await withTestDeviceInventory(
    {
      provider: {
        discover: async (request) =>
          request.platform === 'apple'
            ? { kind: 'inventory', devices: [BOOTED_IOS_SIMULATOR] }
            : { kind: 'declined' },
      },
      local: async () => [androidEmulator],
    },
    async () =>
      await appendDeviceInventoryCheck(
        [],
        req,
        undefined,
        process.env,
        createDoctorDeadline(undefined),
      ),
  );

  assert.deepEqual(
    inventory?.devices.map((device) => device.id),
    [androidEmulator.id, BOOTED_IOS_SIMULATOR.id],
  );
  assert.deepEqual(
    inventory?.hostDevices.map((device) => device.id),
    [androidEmulator.id],
  );
});

const ANDROID_EMULATOR: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};

// A cold macOS host: the first simctl listing waits for the simulator service to start, which can
// outlast the client's envelope. This read answers only when doctor stops it.
async function readUntilStopped(signal: AbortSignal): Promise<never> {
  return await new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

async function doctorInventoryWithPendingApple(
  options: Readonly<{
    platform?: 'ios';
    android?: readonly DeviceInfo[];
    afterAppleStarts?: (request: AbortController) => void;
  }>,
) {
  const requestId = `doctor-inventory-${options.platform ?? 'all'}-${String(options.android?.length)}-${String(Boolean(options.afterAppleStarts))}`;
  const registration = registerRequestAbort(requestId, undefined, {
    resultDeadlineMs: Date.now() + 50,
  });
  const req = {
    token: 't',
    session: 'default',
    command: 'doctor',
    flags: options.platform ? { platform: options.platform } : {},
    meta: { requestId },
  } as DaemonRequest;
  const checks: DoctorCheck[] = [];
  let appleRead: AbortSignal | undefined;
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    const answered = withDeviceInventoryProvider(
      async (request, signal) => {
        if (request.platform === 'apple' || request.platform === 'ios') {
          assert.ok(signal, 'doctor must hand the Apple read a signal it can stop');
          appleRead = signal;
          if (options.afterAppleStarts) {
            assert.ok(registration, 'the request must be registered to cancel it');
            options.afterAppleStarts(registration.controller);
          }
          return await readUntilStopped(signal);
        }
        if (request.platform === 'android') return [...(options.android ?? [])];
        return [];
      },
      async () =>
        await appendDeviceInventoryCheck(
          checks,
          req,
          undefined,
          process.env,
          createDoctorDeadline(requestId),
        ),
    );
    const inventory = await Promise.race([
      answered,
      new Promise<never>((_, reject) => {
        guard = setTimeout(
          () => reject(new Error('doctor kept waiting for the Apple inventory')),
          2_000,
        );
      }),
    ]);
    return { inventory, checks, appleRead };
  } finally {
    clearTimeout(guard);
    clearRequestAbortRegistration(registration);
  }
}

const DEADLINE_REASON = 'doctor_inventory_deadline_exceeded';

test('an unscoped doctor stops an inventory still reading at its result deadline and reports the rest', async () => {
  const { inventory, checks, appleRead } = await doctorInventoryWithPendingApple({
    android: [ANDROID_EMULATOR],
  });

  assert.equal(appleRead?.aborted, true, 'the Apple read must be stopped, not left running');
  assert.deepEqual(
    inventory?.devices.map((device) => device.id),
    [ANDROID_EMULATOR.id],
  );
  assert.equal(checks.find((check) => check.id === 'device')?.status, 'pass');
  const apple = checks.find((check) => check.id === 'device-apple');
  assert.equal(apple?.status, 'warn');
  assert.equal(apple?.evidence?.reason, DEADLINE_REASON);
  assert.match(apple?.hint ?? '', /Run doctor again/);
});

test('a deadline warns for its platform even when no device matches', async () => {
  const { checks } = await doctorInventoryWithPendingApple({});

  const device = checks.find((check) => check.id === 'device');
  assert.equal(device?.status, 'fail');
  const failures = device?.evidence?.failures as { platform: string; reason?: string }[];
  assert.deepEqual(
    failures.map(({ platform, reason }) => [platform, reason]),
    [['apple', DEADLINE_REASON]],
  );
  assert.equal(
    checks.find((check) => check.id === 'device-apple')?.evidence?.reason,
    DEADLINE_REASON,
  );
});

test('a scoped doctor reports its inventory deadline through the same platform warning', async () => {
  const { checks, appleRead } = await doctorInventoryWithPendingApple({ platform: 'ios' });

  assert.equal(appleRead?.aborted, true);
  assert.equal(checks.find((check) => check.id === 'device')?.status, 'fail');
  const ios = checks.find((check) => check.id === 'device-ios');
  assert.equal(ios?.status, 'warn');
  assert.equal(ios?.evidence?.reason, DEADLINE_REASON);
});

for (const platform of [undefined, 'ios'] as const) {
  test(`a canceled request rethrows its reason instead of a ${platform ?? 'unscoped'} doctor result`, async () => {
    const reason = createRequestCanceledError();
    await assert.rejects(
      doctorInventoryWithPendingApple({
        platform,
        android: [ANDROID_EMULATOR],
        afterAppleStarts: (request) => request.abort(reason),
      }),
      (error) => error === reason,
    );
  });
}

test('a host diagnostic local read still running at the deadline gets the platform warning', async () => {
  const requestId = 'doctor-local-inventory-deadline';
  const registration = registerRequestAbort(requestId, undefined, {
    resultDeadlineMs: Date.now() + 50,
  });
  const deadline = createDoctorDeadline(requestId);
  const localInventory = createDoctorLocalInventory(deadline);
  let vegaRead: AbortSignal | undefined;
  const checks: DoctorCheck[] = [];
  try {
    await withTestDeviceInventory(
      {
        // A Vega toolchain check's second device list that has not answered.
        local: async (request, signal) => {
          if (request.platform !== 'vega') return [];
          vegaRead = signal;
          return await readUntilStopped(signal);
        },
      },
      async () => {
        await assert.rejects(localInventory.list({ platform: 'vega', target: 'tv' }), (error) =>
          isDoctorInventoryDeadlineError(error),
        );
      },
    );
    localInventory.appendLateWarnings(checks);
  } finally {
    clearRequestAbortRegistration(registration);
  }

  assert.equal(vegaRead?.aborted, true, 'the Vega read must be stopped, not left running');
  const vega = checks.find((check) => check.id === 'device-vega');
  assert.equal(vega?.status, 'warn');
  assert.equal(vega?.evidence?.reason, DEADLINE_REASON);
});

test.each(['clock', 'timer', 'scoped'])(
  'inventory preserves a refusal at the %s cutoff',
  async (mode) => {
    vi.useFakeTimers();
    const id = 'doctor-inventory-refusal';
    const registration = registerRequestAbort(id, undefined, { resultDeadlineMs: Date.now() + 50 });
    const deadline = createDoctorDeadline(id);
    const checks: DoctorCheck[] = [];
    const release = Promise.withResolvers<void>();
    try {
      await withTestDeviceInventory(
        {
          local: async ({ platform }, signal) => {
            if (platform === 'android') return [ANDROID_EMULATOR];
            await release.promise;
            if (platform === 'vega') throw new AppError('INVALID_ARGS', 'Invalid Vega selector');
            if (platform === 'apple') throw createRequestCanceledError();
            if (platform === 'harmonyos' && mode === 'clock') {
              throw Object.assign(new Error('HDC refused discovery'), { name: 'AbortError' });
            }
            if (platform === 'linux' && mode === 'timer') {
              throw new Error('probe stopped', { cause: signal.reason });
            }
            if (platform === 'linux') return [];
            return await new Promise<never>(() => {});
          },
        },
        async () => {
          const flags = mode === 'scoped' ? { platform: 'vega' as const } : {};
          const req = { token: 't', session: 'default', command: 'doctor', flags, positionals: [] };
          const pending = appendDeviceInventoryCheck(checks, req, undefined, {}, deadline);
          await vi.advanceTimersByTimeAsync(0);
          if (mode === 'clock') vi.setSystemTime(deadline.atMs!);
          else vi.advanceTimersByTime(50);
          release.resolve();
          await pending;
        },
      );
      const row = mode === 'scoped' ? 'device' : 'device-vega';
      assert.equal(checks.find((check) => check.id === row)?.evidence?.code, 'INVALID_ARGS');
      if (mode !== 'scoped') {
        const hdc = checks.find((check) => check.id === 'device-harmonyos');
        if (mode === 'clock') assert.match(hdc?.summary ?? '', /HDC refused discovery/);
        else assert.equal(hdc?.evidence?.reason, DEADLINE_REASON);
        for (const id of ['device-apple', 'device-linux']) {
          assert.equal(checks.find((check) => check.id === id)?.evidence?.reason, DEADLINE_REASON);
        }
      }
    } finally {
      deadline.close();
      clearRequestAbortRegistration(registration);
      vi.useRealTimers();
    }
  },
);

test('an inventory failure before the deadline keeps its earlier evidence shape', async () => {
  const checks: DoctorCheck[] = [];
  const req = { token: 't', session: 'default', command: 'doctor' } as DaemonRequest;

  await withDeviceInventoryProvider(
    async (request) => {
      if (request.platform === 'apple') {
        throw new AppError('COMMAND_FAILED', 'xcrun: error: unable to find utility "simctl"', {
          reason: 'xcrun-tool-not-found',
        });
      }
      if (request.platform === 'android') return [ANDROID_EMULATOR];
      return [];
    },
    async () =>
      await appendDeviceInventoryCheck(
        checks,
        req,
        undefined,
        process.env,
        createDoctorDeadline(undefined),
      ),
  );

  assert.deepEqual(checks.find((check) => check.id === 'device-apple')?.evidence, {
    platform: 'apple',
    code: 'COMMAND_FAILED',
  });
  const failures = checks.find((check) => check.id === 'device')?.evidence?.failures as object[];
  assert.ok(failures.every((failure) => !('reason' in failure)));
});

test('a doctor check streams an uncolored line and its status as a marker', async () => {
  const events: RequestProgressEvent[] = [];
  const checks: DoctorCheck[] = [];

  await withRequestProgressSink(
    (event) => events.push(event),
    async () => {
      appendDoctorCheck(checks, {
        id: 'device',
        status: 'warn',
        summary: 'No device',
        hint: 'Boot one',
      });
    },
  );

  assert.deepEqual(events, [
    {
      type: 'command',
      status: 'progress',
      message: '! device: No device\n  hint: Boot one',
      marker: 'warn',
    },
  ]);
});

test('resolveSolePhysicalIosDoctorDevice returns the sole physical iOS device doctor can mean', () => {
  const physicalIos: DeviceInfo = {
    platform: 'apple',
    appleOs: 'ios',
    id: 'IPHONE-1',
    name: 'iPhone',
    kind: 'device',
    booted: true,
  };
  assert.equal(
    resolveSolePhysicalIosDoctorDevice({
      devices: [physicalIos],
      hostDevices: [physicalIos],
      platform: 'ios',
      target: 'mobile',
    }),
    physicalIos,
  );
  assert.equal(
    resolveSolePhysicalIosDoctorDevice({
      devices: [BOOTED_IOS_SIMULATOR],
      hostDevices: [BOOTED_IOS_SIMULATOR],
      platform: 'ios',
      target: 'mobile',
    }),
    undefined,
  );
  assert.equal(
    resolveSolePhysicalIosDoctorDevice({
      devices: [physicalIos, BOOTED_IOS_SIMULATOR],
      hostDevices: [physicalIos, BOOTED_IOS_SIMULATOR],
      platform: 'ios',
      target: 'mobile',
    }),
    undefined,
  );
  const unreachable: DeviceInfo = { ...physicalIos, id: 'IPHONE-2', booted: false };
  const select = (...devices: DeviceInfo[]) =>
    resolveSolePhysicalIosDoctorDevice({
      devices,
      hostDevices: devices,
      platform: 'ios',
      target: 'mobile',
    });
  assert.equal(select(unreachable), unreachable);
  assert.equal(select(unreachable, physicalIos), physicalIos);
  assert.equal(select(unreachable, BOOTED_IOS_SIMULATOR), undefined);
  assert.equal(select(unreachable, { ...unreachable, id: 'IPHONE-3' }), undefined);
  assert.equal(select({ ...BOOTED_IOS_SIMULATOR, booted: false }), undefined);
  assert.equal(select(), undefined);
  assert.equal(resolveSolePhysicalIosDoctorDevice(undefined), undefined);
});
