import { expect, test, vi } from 'vitest';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  countDiagnosticEventsByPhase,
  emitDiagnostic,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import { bindAndroidAdbHostStub } from '../adb-host.fixtures.ts';
import { confirmAndroidDeviceOnline, ensureAndroidReady } from './runtime.ts';

// Spied so a test can read one diagnostic's payload; the real emitter still runs, so the scope's
// phase tally that other tests count keeps working.
vi.mock('@agent-device/host-kit/diagnostics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/diagnostics')>();
  return { ...actual, emitDiagnostic: vi.fn(actual.emitDiagnostic) };
});

function launchStopPayloads(
  phase = 'android_emulator_launch_stop_failed',
): Array<Record<string, unknown>> {
  return vi
    .mocked(emitDiagnostic)
    .mock.calls.map(([diagnostic]) => diagnostic)
    .filter((diagnostic) => (diagnostic as { phase?: string }).phase === phase)
    .map((diagnostic) => (diagnostic as { data: Record<string, unknown> }).data);
}

test('cancellation interrupts Android boot polling and hands the launched emulator to the composed stop', async () => {
  const controller = new AbortController();
  const terminate = vi.fn(async () => {});
  const stopUnownedAndroidEmulatorLaunch = vi.fn(async () => ({ outcome: 'stopped' }) as const);
  let rejectBootProbe: ((error: unknown) => void) | undefined;
  let discoveries = 0;
  const host = {
    commands: {
      which: async () => 'tool',
      run: vi.fn(
        async (_request, signal) =>
          await new Promise((_, reject) => {
            rejectBootProbe = reject;
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      ),
    },
    toolchains: { prepare: async () => {} },
    clock: { now: () => 1, sleep: async () => {} },
    deviceReadiness: {
      applePhysical: { ensureConnected: async () => {} },
      appleAutomation: {
        keepHot: () => {},
        markBooted: () => {},
        wasRecentlyObservedBooted: async () => false,
      },
      androidEmulator: {
        discover: async () => {
          discoveries += 1;
          return discoveries === 1 ? [stoppedAvd()] : [runningEmulator()];
        },
        launch: async () => 4242,
        terminate,
      },
    },
  } as unknown as PlatformRuntimeHost;

  const pending = ensureAndroidReady(
    host,
    stoppedAvd(),
    { headless: true, stopUnownedAndroidEmulatorLaunch },
    controller.signal,
  );
  await vi.waitFor(() => expect(rejectBootProbe).toBeTypeOf('function'));
  const reason = new Error('cancel boot');
  controller.abort(reason);

  await expect(pending).rejects.toBe(reason);
  // The boot resolved the serial, so the cancelled launch is the composed stop's to settle, and
  // only after it has proved no other session or claim owns the emulator (#4993).
  expect(stopUnownedAndroidEmulatorLaunch).toHaveBeenCalledWith(
    expect.objectContaining({
      pid: 4242,
      device: expect.objectContaining({ id: 'emulator-5554' }),
    }),
  );
  expect(terminate).not.toHaveBeenCalled();
});

function timedHost(overrides: { bootCompleted: string; discover: () => DeviceInfo[] }) {
  let now = 1_000;
  const run = vi.fn(async (_request?: { executable?: string; args?: readonly string[] }) => ({
    stdout: overrides.bootCompleted,
    stderr: '',
    exitCode: 0,
  }));
  const terminate = vi.fn(async () => {});
  const launch = vi.fn(async () => 4242);
  const host = {
    commands: { which: async () => 'tool', run },
    toolchains: { prepare: async () => {} },
    clock: {
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
    },
    deviceReadiness: {
      androidEmulator: {
        discover: async () => overrides.discover(),
        launch,
        terminate,
      },
    },
  } as unknown as PlatformRuntimeHost;
  return { host, run, launch, terminate, elapsed: () => now - 1_000 };
}

test('retries the claimed emulator once after an offline refusal', async () => {
  const { host, run } = timedHost({ bootCompleted: '1', discover: () => [] });
  const ready = { stdout: '1', stderr: '', exitCode: 0 };
  const execAdb = vi
    .fn<ReturnType<typeof bindAndroidAdbHostStub>['execAdb']>()
    .mockResolvedValueOnce({ stdout: '', stderr: 'adb: device offline', exitCode: 1 })
    .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 })
    .mockResolvedValueOnce(ready);
  bindAndroidAdbHostStub({ execAdb });

  await confirmAndroidDeviceOnline(host, runningEmulator(), 5_000, new AbortController().signal);

  expect(run).not.toHaveBeenCalled();
  expect(execAdb.mock.calls.map(([invocation]) => invocation.command)).toEqual([
    ['shell', 'getprop', 'sys.boot_completed'],
    [],
    ['shell', 'getprop', 'sys.boot_completed'],
  ]);
  expect(execAdb.mock.calls[1]?.[0].target.waitFor).toBe('wait-for-device');
});

test.each([
  [{ timeoutMs: 1 }, { reason: 'android-readiness-probe-failed', adbFailure: 'timeout' }],
  [{ reason: 'request_canceled' }, { reason: 'request_canceled' }],
])('a failed online check with %o leaves with a reason', async (details, expected) => {
  const { host } = timedHost({ bootCompleted: '1', discover: () => [] });
  const execAdb = vi.fn().mockRejectedValue(new AppError('COMMAND_FAILED', 'probe', details));
  bindAndroidAdbHostStub({ execAdb });
  await expect(
    confirmAndroidDeviceOnline(host, runningEmulator(), 5_000, new AbortController().signal),
  ).rejects.toMatchObject({ message: 'probe', details: { ...expected, dispatched: 'no' } });
});

test('a startup deadline bounds the emulator boot wait and expiry reports boot_timeout without killing the emulator', async () => {
  const { host, run, terminate, elapsed } = timedHost({
    bootCompleted: '0',
    discover: () => [runningEmulator()],
  });

  await expect(
    ensureAndroidReady(
      host,
      runningEmulator(),
      { headless: false, deadlineAtMs: 3_000 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ details: { reason: 'boot_timeout', serial: 'emulator-5554' } });

  expect(elapsed()).toBeLessThan(5_000);
  expect(run).toHaveBeenCalled();
  expect(terminate).not.toHaveBeenCalled();
});

test('a startup deadline also bounds waiting for a launched emulator to appear', async () => {
  const { host, elapsed, terminate } = timedHost({
    bootCompleted: '1',
    discover: () => [stoppedAvd()],
  });

  await expect(
    ensureAndroidReady(
      host,
      stoppedAvd(),
      { headless: true, deadlineAtMs: 3_000 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ details: { reason: 'boot_timeout' } });
  expect(elapsed()).toBeLessThan(5_000);
  expect(terminate).not.toHaveBeenCalled();
});

test('expiry of a launched emulator that never reports boot_completed leaves it running', async () => {
  let discoveries = 0;
  const { host, terminate } = timedHost({
    bootCompleted: '0',
    discover: () => (++discoveries === 1 ? [stoppedAvd()] : [runningEmulator()]),
  });

  await expect(
    ensureAndroidReady(
      host,
      stoppedAvd(),
      { headless: true, deadlineAtMs: 3_000 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ details: { reason: 'boot_timeout', serial: 'emulator-5554' } });
  expect(terminate).not.toHaveBeenCalled();
});

test('a launched emulator gets the remaining startup budget for its window watcher', async () => {
  let discoveries = 0;
  const { host, launch } = timedHost({
    bootCompleted: '1',
    discover: () => (++discoveries === 1 ? [stoppedAvd()] : [runningEmulator()]),
  });

  await ensureAndroidReady(
    host,
    stoppedAvd(),
    { headless: false, deadlineAtMs: 31_000 },
    new AbortController().signal,
  );

  expect(launch).toHaveBeenCalledWith('Pixel_9', false, 30_000);
});

test('reports a bound launch identity once for the discovered serial', async () => {
  let discoveries = 0;
  const { host } = timedHost({
    bootCompleted: '1',
    discover: () => (++discoveries === 1 ? [stoppedAvd()] : [runningEmulator()]),
  });
  const identity = { pid: 4242, startTime: 'start' };
  const bind = vi.fn(async () => identity);
  Object.assign(host.deviceReadiness.androidEmulator, { bindLaunchedEmulator: bind });
  const observer = vi.fn();
  const result = await ensureAndroidReady(
    host,
    stoppedAvd(),
    {
      headless: true,
      onAndroidEmulatorLaunch: observer,
    },
    new AbortController().signal,
  );
  expect(bind).toHaveBeenCalledWith(4242, expect.objectContaining({ id: 'emulator-5554' }));
  expect(observer).toHaveBeenCalledExactlyOnceWith(identity);
  expect(result).toEqual({ ...runningEmulator(), booted: true });
});

test('only a launch this host made reports, including one it could not name', async () => {
  const observer = vi.fn();
  const existing = timedHost({ bootCompleted: '1', discover: () => [runningEmulator()] });
  const bind = vi.fn(async () => undefined);
  Object.assign(existing.host.deviceReadiness.androidEmulator, { bindLaunchedEmulator: bind });
  await ensureAndroidReady(
    existing.host,
    stoppedAvd(),
    { headless: false, onAndroidEmulatorLaunch: observer },
    new AbortController().signal,
  );
  expect(bind).not.toHaveBeenCalled();
  expect(observer).not.toHaveBeenCalled();
  let discoveries = 0;
  const launched = timedHost({
    bootCompleted: '1',
    discover: () => (++discoveries === 1 ? [stoppedAvd()] : [runningEmulator()]),
  });
  Object.assign(launched.host.deviceReadiness.androidEmulator, { bindLaunchedEmulator: bind });
  await ensureAndroidReady(
    launched.host,
    stoppedAvd(),
    { headless: true, onAndroidEmulatorLaunch: observer },
    new AbortController().signal,
  );
  expect(bind).toHaveBeenCalledOnce();
  // The host launched this emulator and could not read its start time: the caller is told a launch
  // happened with no identity, which is what keeps it from mistaking an outside emulator for its own.
  expect(observer).toHaveBeenCalledExactlyOnceWith(undefined);
});

test('abort during binding suppresses the observation and hands the launch to the composed stop', async () => {
  let discoveries = 0;
  const { host, terminate } = timedHost({
    bootCompleted: '1',
    discover: () => (++discoveries === 1 ? [stoppedAvd()] : [runningEmulator()]),
  });
  const controller = new AbortController();
  const reason = new Error('cancel binding');
  Object.assign(host.deviceReadiness.androidEmulator, {
    bindLaunchedEmulator: async () => {
      controller.abort(reason);
      return { pid: 4242, startTime: 'start' };
    },
  });
  const observer = vi.fn();
  const stopUnownedAndroidEmulatorLaunch = vi.fn(async () => ({ outcome: 'stopped' }) as const);
  await expect(
    ensureAndroidReady(
      host,
      stoppedAvd(),
      {
        headless: true,
        onAndroidEmulatorLaunch: observer,
        stopUnownedAndroidEmulatorLaunch,
      },
      controller.signal,
    ),
  ).rejects.toBe(reason);
  expect(observer).not.toHaveBeenCalled();
  // The composed stop is asked for the launch, carrying the host's own bound stop.
  expect(stopUnownedAndroidEmulatorLaunch).toHaveBeenCalledExactlyOnceWith({
    pid: 4242,
    device: expect.objectContaining({ id: 'emulator-5554' }),
    stop: expect.any(Function),
  });
  expect(terminate).not.toHaveBeenCalled();
});

test('without a deadline the default 120s boot wait applies', async () => {
  const { host, elapsed } = timedHost({ bootCompleted: '0', discover: () => [runningEmulator()] });

  await expect(
    ensureAndroidReady(host, runningEmulator(), { headless: false }, new AbortController().signal),
  ).rejects.toMatchObject({ details: { reason: 'boot_timeout' } });
  expect(elapsed()).toBeGreaterThanOrEqual(120_000);
});

type ProbeResult = { stdout: string; stderr: string; exitCode: number };

/**
 * A host whose boot probe replays the given results in order, then keeps returning the last one.
 * With `launched`, the first inventory answer is a stopped AVD, so the flow launches one (pid 4242)
 * and every later answer shows it running: that is when the probe results decide.
 */
function probeHost(
  sequence: readonly (ProbeResult | Error)[],
  options: Readonly<{ launched?: boolean }> = {},
) {
  let now = 1_000;
  let discoveries = 0;
  const queue = [...sequence];
  const run = vi.fn(async () => {
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next instanceof Error) throw next;
    return next as ProbeResult;
  });
  const terminate = vi.fn(async () => {});
  const host = {
    commands: { which: async () => 'tool', run },
    toolchains: { prepare: async () => {} },
    clock: {
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
    },
    deviceReadiness: {
      androidEmulator: {
        discover: async () =>
          options.launched === true && ++discoveries === 1 ? [stoppedAvd()] : [runningEmulator()],
        launch: async () => 4242,
        terminate,
      },
    },
  } as unknown as PlatformRuntimeHost;
  return { host, run, terminate, elapsed: () => now - 1_000 };
}

const BOOTED_PROBE: ProbeResult = { stdout: '1\n', stderr: '', exitCode: 0 };

test('identical probe failure text retries on transient typed evidence and fails promptly on terminal typed evidence', async () => {
  const text = 'adb shell getprop sys.boot_completed failed';
  const typed = { adbFailure: 'device_not_found', retriable: true };
  const input = { headless: false, deadlineAtMs: 30_000 };

  const transient = probeHost([new AppError('COMMAND_FAILED', text, typed), BOOTED_PROBE]);
  await expect(
    ensureAndroidReady(transient.host, runningEmulator(), input, new AbortController().signal),
  ).resolves.toMatchObject({ booted: true });
  expect(transient.run).toHaveBeenCalledTimes(2);

  const terminal = probeHost([
    new AppError('COMMAND_FAILED', text, { ...typed, adbHostRefusal: true }),
    BOOTED_PROBE,
  ]);
  await expect(
    ensureAndroidReady(terminal.host, runningEmulator(), input, new AbortController().signal),
  ).rejects.toMatchObject({
    message: text,
    details: { adbHostRefusal: true, reason: 'ADB_TRANSPORT_UNAVAILABLE', serial: 'emulator-5554' },
  });
  expect(terminal.run).toHaveBeenCalledTimes(1);
  expect(terminal.elapsed()).toBe(0);
});

test.each(['error: device unauthorized', 'device unauthorized'])(
  'a terminal typed unauthorized observation (%s) fails after one poll, not at the deadline',
  async (stderr) => {
    const { host, run } = probeHost([{ stdout: '', stderr, exitCode: 1 }]);

    await expect(
      ensureAndroidReady(
        host,
        runningEmulator(),
        { headless: false, deadlineAtMs: 30_000 },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: {
        adbFailure: 'device_unauthorized',
        reason: 'ADB_TRANSPORT_UNAVAILABLE',
        serial: 'emulator-5554',
      },
    });
    expect(run).toHaveBeenCalledTimes(1);
  },
);

test('a retriable device-not-found host refusal stays terminal', async () => {
  const { host, run } = probeHost([
    { stdout: '', stderr: "error: device 'emulator-5554' not found", exitCode: 1 },
  ]);

  await expect(
    ensureAndroidReady(
      host,
      runningEmulator(),
      { headless: false, deadlineAtMs: 30_000 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({
    details: {
      adbFailure: 'device_not_found',
      retriable: true,
      adbHostRefusal: true,
      reason: 'ADB_TRANSPORT_UNAVAILABLE',
    },
  });
  expect(run).toHaveBeenCalledTimes(1);
});

// A nonzero probe exit is not terminal by itself: typed offline evidence is transient, so the
// poller retries. Without this, a change that makes every nonzero exit terminal would pass.
test('an offline probe exit retries and resolves once the device reports booted', async () => {
  const { host, run } = probeHost([
    { stdout: '', stderr: 'error: device offline', exitCode: 1 },
    { stdout: '1\n', stderr: '', exitCode: 0 },
  ]);

  await expect(
    ensureAndroidReady(
      host,
      runningEmulator(),
      { headless: false, deadlineAtMs: 30_000 },
      new AbortController().signal,
    ),
  ).resolves.toBeDefined();
  expect(run).toHaveBeenCalledTimes(2);
});

test('a terminal probe failure keeps the original cause', async () => {
  const cause = new Error('spawn adb ENOENT');
  const { host } = probeHost([new AppError('TOOL_MISSING', 'adb not found in PATH', {}, cause)]);

  await expect(
    ensureAndroidReady(
      host,
      runningEmulator(),
      { headless: false, deadlineAtMs: 30_000 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'TOOL_MISSING', cause });
});

test('an unclassified nonzero probe exit stays terminal instead of becoming boot_timeout', async () => {
  const { host, run } = probeHost([{ stdout: '', stderr: 'error: closed', exitCode: 1 }]);

  await expect(
    ensureAndroidReady(
      host,
      runningEmulator(),
      { headless: false, deadlineAtMs: 30_000 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({
    details: { reason: 'BOOT_COMMAND_FAILED', serial: 'emulator-5554' },
  });
  expect(run).toHaveBeenCalledTimes(1);
});

test('offline wording on stdout carries no typed evidence and stays terminal', async () => {
  const { host, run } = probeHost([{ stdout: 'device offline', stderr: '', exitCode: 1 }]);

  const failure = await ensureAndroidReady(
    host,
    runningEmulator(),
    { headless: false, deadlineAtMs: 30_000 },
    new AbortController().signal,
  ).then(
    () => {
      throw new Error('expected readiness to fail');
    },
    (error: unknown) => error,
  );
  expect(failure).toMatchObject({ details: { reason: 'BOOT_COMMAND_FAILED' } });
  expect((failure as { details?: Record<string, unknown> }).details?.adbFailure).toBeUndefined();
  expect(run).toHaveBeenCalledTimes(1);
});

test('a probe-level timeout is a typed ANDROID_BOOT_TIMEOUT terminal, not a raw exec timeout', async () => {
  const { host, run } = probeHost([
    new AppError('COMMAND_FAILED', 'adb timed out after 10000ms', { timeoutMs: 10_000 }),
  ]);

  await expect(
    ensureAndroidReady(
      host,
      runningEmulator(),
      { headless: false, deadlineAtMs: 30_000 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({
    // The readiness deadline was not reached, so the message names the adb layer that timed out.
    message: 'adb timed out after 10000ms',
    details: { adbFailure: 'timeout', reason: 'ANDROID_BOOT_TIMEOUT', serial: 'emulator-5554' },
  });
  expect(run).toHaveBeenCalledTimes(1);
});

test('a probe failure that lands on the readiness deadline reports the spent budget', async () => {
  const { host } = probeHost([]);
  // The probe uses the last of the budget before it fails: the clock passes the deadline.
  Object.assign(host.commands, {
    run: async () => {
      await host.clock.sleep(10_000);
      throw new AppError('COMMAND_FAILED', 'adb timed out after 10000ms', { timeoutMs: 10_000 });
    },
  });

  await expect(
    ensureAndroidReady(
      host,
      runningEmulator(),
      { headless: false, deadlineAtMs: 5_000 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({
    message: 'Android device did not finish booting in time',
    details: { reason: 'ANDROID_BOOT_TIMEOUT' },
  });
});

test('a missing tool keeps its code and message when the probe also spent the budget', async () => {
  const { host } = probeHost([]);
  Object.assign(host.commands, {
    run: async () => {
      await host.clock.sleep(10_000);
      throw new AppError('TOOL_MISSING', 'adb not found in PATH');
    },
  });

  await expect(
    ensureAndroidReady(
      host,
      runningEmulator(),
      { headless: false, deadlineAtMs: 5_000 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'TOOL_MISSING', message: 'adb not found in PATH' });
});

test('an unauthorized device keeps its own message when the probe also spent the budget', async () => {
  const { host } = probeHost([]);
  Object.assign(host.commands, {
    run: async () => {
      await host.clock.sleep(10_000);
      return { stdout: '', stderr: 'error: device unauthorized.', exitCode: 1 };
    },
  });

  const failure = await ensureAndroidReady(
    host,
    runningEmulator(),
    { headless: false, deadlineAtMs: 5_000 },
    new AbortController().signal,
  ).catch((error: unknown) => error);

  expect(failure).toMatchObject({ details: { reason: 'ADB_TRANSPORT_UNAVAILABLE' } });
  expect((failure as Error).message).not.toBe('Android device did not finish booting in time');
});

test('a probe that throws a plain Error fails as a command failure, not UNKNOWN', async () => {
  const { host } = probeHost([new Error('spawn adb EACCES')]);

  await expect(
    ensureAndroidReady(
      host,
      runningEmulator(),
      { headless: false, deadlineAtMs: 30_000 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'COMMAND_FAILED', message: 'spawn adb EACCES' });
});

test('a thrown offline wording without typed details does not retry, proving text cannot drive the verdict', async () => {
  const { host, run } = probeHost([new AppError('COMMAND_FAILED', 'device offline')]);

  await expect(
    ensureAndroidReady(
      host,
      runningEmulator(),
      { headless: false, deadlineAtMs: 30_000 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ details: { reason: 'BOOT_COMMAND_FAILED' } });
  expect(run).toHaveBeenCalledTimes(1);
});

// Each case below decides what happens to an emulator this request launched (pid 4242) when its
// boot fails: a failure with the startup budget still unspent settles the launch through the
// composed stop, a spent budget leaves it booting, and an emulator that was already running is
// never this request's to stop.
test('a launch whose recording failed still reaches the composed stop', async () => {
  let discoveries = 0;
  const { host, terminate } = timedHost({
    bootCompleted: '1',
    discover: () => (++discoveries === 1 ? [stoppedAvd()] : [runningEmulator()]),
  });
  const bindFailure = new AppError('COMMAND_FAILED', 'host refused to record the launch');
  Object.assign(host.deviceReadiness.androidEmulator, {
    bindLaunchedEmulator: async () => {
      throw bindFailure;
    },
  });
  const stopUnownedAndroidEmulatorLaunch = vi.fn(async () => ({ outcome: 'stopped' }) as const);

  await expect(
    ensureAndroidReady(
      host,
      stoppedAvd(),
      {
        headless: true,
        deadlineAtMs: 30_000,
        onAndroidEmulatorLaunch: vi.fn(),
        stopUnownedAndroidEmulatorLaunch,
      },
      new AbortController().signal,
    ),
  ).rejects.toBe(bindFailure);
  // The recording failure stays the reported failure, and the composed stop is still the one that
  // decides for the launch; what the host recorded about it is the host's own to answer inside
  // its bound stop.
  expect(stopUnownedAndroidEmulatorLaunch).toHaveBeenCalledWith(
    expect.objectContaining({ pid: 4242, stop: expect.any(Function) }),
  );
  expect(terminate).not.toHaveBeenCalled();
});

test('a boot probe that fails inside the budget hands the launched emulator to the composed stop', async () => {
  const { host, terminate, run } = probeHost(
    [{ stdout: '', stderr: 'error: closed', exitCode: 1 }],
    { launched: true },
  );
  const stopUnownedAndroidEmulatorLaunch = vi.fn(async () => ({ outcome: 'stopped' }) as const);

  await expect(
    ensureAndroidReady(
      host,
      stoppedAvd(),
      { headless: true, deadlineAtMs: 30_000, stopUnownedAndroidEmulatorLaunch },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ details: { reason: 'BOOT_COMMAND_FAILED' } });
  expect(run).toHaveBeenCalledTimes(1);
  // The boot resolved the serial, so the settled launch is the composed stop's (#4993).
  expect(stopUnownedAndroidEmulatorLaunch).toHaveBeenCalledWith(
    expect.objectContaining({
      pid: 4242,
      device: expect.objectContaining({ id: 'emulator-5554' }),
    }),
  );
  expect(terminate).not.toHaveBeenCalled();
});

test('discovery that goes wrong after the launch hands the emulator to the composed stop', async () => {
  let discoveries = 0;
  const discoveryFailure = new AppError('COMMAND_FAILED', 'adb devices failed');
  const { host, terminate } = timedHost({
    bootCompleted: '1',
    discover: () => {
      discoveries += 1;
      if (discoveries === 1) return [stoppedAvd()];
      if (discoveries === 2) return [runningEmulator()];
      throw discoveryFailure;
    },
  });
  const stopUnownedAndroidEmulatorLaunch = vi.fn(async () => ({ outcome: 'stopped' }) as const);

  await expect(
    ensureAndroidReady(
      host,
      stoppedAvd(),
      { headless: true, deadlineAtMs: 30_000, stopUnownedAndroidEmulatorLaunch },
      new AbortController().signal,
    ),
  ).rejects.toBe(discoveryFailure);
  expect(stopUnownedAndroidEmulatorLaunch).toHaveBeenCalledWith(
    expect.objectContaining({ pid: 4242 }),
  );
  expect(terminate).not.toHaveBeenCalled();
});

test('a boot probe that spends the startup budget leaves the launched emulator booting', async () => {
  const { host, terminate } = probeHost([], { launched: true });
  // The probe uses the last of the budget before it fails: the clock passes the deadline.
  Object.assign(host.commands, {
    run: async () => {
      await host.clock.sleep(10_000);
      throw new AppError('COMMAND_FAILED', 'adb timed out after 10000ms', { timeoutMs: 10_000 });
    },
  });

  const failure = await ensureAndroidReady(
    host,
    stoppedAvd(),
    { headless: true, deadlineAtMs: 5_000 },
    new AbortController().signal,
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({ details: { reason: 'ANDROID_BOOT_TIMEOUT' } });
  // Keeping the launch is this boot wait's own knowledge, never a `details` field on the wire.
  expect(
    (failure as { details?: Record<string, unknown> }).details?.bootBudgetSpent,
  ).toBeUndefined();
  expect(terminate).not.toHaveBeenCalled();
});

test('a step that fails after the boot is done stops the launched emulator past the deadline', async () => {
  let discoveries = 0;
  const lateFailure = new AppError('COMMAND_FAILED', 'adb devices failed');
  const { host, terminate } = timedHost({
    bootCompleted: '1',
    discover: () => {
      discoveries += 1;
      if (discoveries === 1) return [stoppedAvd()];
      // Discovery names the running emulator and the boot completes on its own serial.
      if (discoveries === 2) return [runningEmulator()];
      // This third read is the refresh after the boot is done, and it fails once the clock is
      // past the startup deadline. A spent budget keeps an emulator that is still coming up, and
      // this one is already up, so the launch is this request's to stop.
      host.clock.sleep(60_000);
      throw lateFailure;
    },
  });
  // Discovery named the serial, so the failed launch is settled through the one composed stop:
  // its bound host stop is the request's terminate.
  const stopUnownedAndroidEmulatorLaunch = vi.fn(async ({ stop }) => {
    await stop();
    return { outcome: 'stopped' } as const;
  });

  await expect(
    ensureAndroidReady(
      host,
      stoppedAvd(),
      { headless: true, deadlineAtMs: 30_000, stopUnownedAndroidEmulatorLaunch },
      new AbortController().signal,
    ),
  ).rejects.toBe(lateFailure);
  expect(stopUnownedAndroidEmulatorLaunch).toHaveBeenCalledWith(
    expect.objectContaining({ pid: 4242, device: runningEmulator() }),
  );
  expect(terminate).toHaveBeenCalledWith(4242);
});

test('an emulator that was already running is not stopped when its boot probe fails', async () => {
  const { host, terminate } = probeHost([{ stdout: '', stderr: 'error: closed', exitCode: 1 }]);

  await expect(
    ensureAndroidReady(
      host,
      runningEmulator(),
      { headless: false, deadlineAtMs: 30_000 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ details: { reason: 'BOOT_COMMAND_FAILED' } });
  expect(terminate).not.toHaveBeenCalled();
});

// #5745: a route that resolved a running-but-booting emulator at its own serial — the close path's
// `ensureReady` is one — must keep readiness on that serial. If the emulator leaves inventory
// between reads, inventory can now list the same AVD stopped, and discovering by name would cold
// launch a replacement for it. Readiness waits on the serial instead, and a replacement is never
// launched for a device the request named by serial.
test('a running emulator that leaves inventory between reads is waited on by its serial, never replaced', async () => {
  const { host, run, launch } = timedHost({
    bootCompleted: '0',
    discover: () => [stoppedAvd()],
  });

  await expect(
    ensureAndroidReady(
      host,
      runningEmulator(),
      { headless: false, deadlineAtMs: 5_000 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ details: { reason: 'boot_timeout' } });

  // The wait ran on the serial the request named, and nothing was launched for the stopped AVD
  // that inventory now lists instead.
  expect(launch).not.toHaveBeenCalled();
  expect(run.mock.calls[0]?.[0]?.args).toContain('emulator-5554');
});

test('a running emulator that finishes booting is reported booted on its own serial', async () => {
  const { host, run, launch } = timedHost({
    bootCompleted: '1',
    discover: () => [stoppedAvd()],
  });

  await expect(
    ensureAndroidReady(
      host,
      runningEmulator(),
      { headless: false, deadlineAtMs: 30_000 },
      new AbortController().signal,
    ),
  ).resolves.toMatchObject({ id: 'emulator-5554', booted: true });

  // The boot completed on the serial the request named; no replacement was launched for it.
  expect(launch).not.toHaveBeenCalled();
  expect(run.mock.calls[0]?.[0]?.args).toContain('emulator-5554');
});

// #4993: a second client can bind to the emulator this one is still booting. Whoever owns it then,
// this boot's failed launch is settled only by the composed stop, which proves no other session or
// claim owns the emulator before it signals. Readiness delegates; the daemon lane owns the proof.
test('a failed boot with no composed stop keeps its launch and records why', async () => {
  await withDiagnosticsScope({ command: 'boot' }, async () => {
    const { host, terminate } = probeHost([{ stdout: '', stderr: 'error: closed', exitCode: 1 }], {
      launched: true,
    });

    await expect(
      ensureAndroidReady(
        host,
        stoppedAvd(),
        { headless: true, deadlineAtMs: 30_000 },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ details: { reason: 'BOOT_COMMAND_FAILED' } });
    // Stopping requires the composed stop's proof of no other owner; without one the launch is
    // kept rather than risked on a device another client may have taken.
    expect(terminate).not.toHaveBeenCalled();
    expect(countDiagnosticEventsByPhase(['android_emulator_launch_stop_uncomposed'])).toBe(1);
  });
});

test('a composed stop that cannot answer keeps the launch and the boot failure', async () => {
  await withDiagnosticsScope({ command: 'boot' }, async () => {
    const { host, terminate } = probeHost([{ stdout: '', stderr: 'error: closed', exitCode: 1 }], {
      launched: true,
    });
    const stopUnownedAndroidEmulatorLaunch = vi.fn(async (): Promise<never> => {
      throw new Error('claim state unreadable');
    });

    await expect(
      ensureAndroidReady(
        host,
        stoppedAvd(),
        { headless: true, deadlineAtMs: 30_000, stopUnownedAndroidEmulatorLaunch },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ details: { reason: 'BOOT_COMMAND_FAILED' } });
    // A stop that throws instead of answering keeps the launch (#4764 rule) and never replaces
    // the boot failure the caller is owed.
    expect(terminate).not.toHaveBeenCalled();
    expect(countDiagnosticEventsByPhase(['android_emulator_launch_stop_failed'])).toBe(1);
    // The diagnostic carries both failure texts: the stop's own error and the boot failure it
    // kept, so neither is lost behind the verdict.
    expect(launchStopPayloads()).toEqual([
      expect.objectContaining({
        pid: 4242,
        device: 'emulator-5554',
        error: 'claim state unreadable',
        bootFailure: 'Android boot probe failed',
      }),
    ]);
  });
});

// #5759: ownership is recorded under the emulator's serial, so a boot that failed before discovery
// named one keeps its launch: naming a serial after the fact would settle the stop on an inventory
// pass the failed request's own scope can only fail, and a hidden claimed launch beside a visible
// same-exact-name emulator defeats the uniqueness any such pass could see. The deferral is recorded.
test('a failure before a serial is resolved keeps the launch and records the deferral', async () => {
  await withDiagnosticsScope({ command: 'boot' }, async () => {
    let discoveries = 0;
    const discoveryFailure = new AppError('COMMAND_FAILED', 'adb devices failed');
    const { host, terminate, run } = timedHost({
      bootCompleted: '1',
      discover: () => {
        discoveries += 1;
        if (discoveries === 1) return [stoppedAvd()];
        throw discoveryFailure;
      },
    });
    const stopUnownedAndroidEmulatorLaunch = vi.fn(async () => ({ outcome: 'stopped' }) as const);

    await expect(
      ensureAndroidReady(
        host,
        stoppedAvd(),
        { headless: true, deadlineAtMs: 30_000, stopUnownedAndroidEmulatorLaunch },
        new AbortController().signal,
      ),
    ).rejects.toBe(discoveryFailure);
    // The launch is kept: no host terminate, no composed stop, and no read after the failure —
    // the available answer and the failed discovery are the only ones this request made.
    expect(terminate).not.toHaveBeenCalled();
    expect(stopUnownedAndroidEmulatorLaunch).not.toHaveBeenCalled();
    expect(discoveries).toBe(2);
    expect(run).not.toHaveBeenCalled();
    expect(countDiagnosticEventsByPhase(['android_emulator_launch_stop_deferred'])).toBe(1);
    // The deferral record is exact and typed: the discovery read is the only failure that can
    // reach this event before a serial, so it carries that specific cause and never the
    // failure's raw text.
    expect(launchStopPayloads('android_emulator_launch_stop_deferred')).toEqual([
      {
        pid: 4242,
        device: 'Pixel_9',
        reason: 'serial-unnamed',
        bootFailureReason: 'discovery-failed',
      },
    ]);
  });
});

test('a cancel that arrives before discovery names a serial keeps the launch and records the deferral', async () => {
  await withDiagnosticsScope({ command: 'boot' }, async () => {
    const controller = new AbortController();
    // The abort carries its own typed reason, and the discovery read fails with a different
    // error: the request must surface the original abort reason, not the failure it broke on.
    const cancel = new Error('cancel during discovery');
    const discoveryFailure = new Error('discovery read failed under the canceled signal');
    let discoveries = 0;
    const { host, terminate } = timedHost({
      bootCompleted: '1',
      discover: () => {
        discoveries += 1;
        if (discoveries === 1) return [stoppedAvd()];
        controller.abort(cancel);
        throw discoveryFailure;
      },
    });
    const stopUnownedAndroidEmulatorLaunch = vi.fn(async () => ({ outcome: 'stopped' }) as const);

    await expect(
      ensureAndroidReady(
        host,
        stoppedAvd(),
        { headless: true, deadlineAtMs: 30_000, stopUnownedAndroidEmulatorLaunch },
        controller.signal,
      ),
    ).rejects.toBe(cancel);
    // The canceled request keeps its launch too: the abort owner owns the cancellation, the
    // deferral is recorded with the typed cancellation reason the caller's signal proves — not
    // the failure's text — and no read runs under the signal the cancellation just ended.
    expect(terminate).not.toHaveBeenCalled();
    expect(stopUnownedAndroidEmulatorLaunch).not.toHaveBeenCalled();
    expect(discoveries).toBe(2);
    expect(countDiagnosticEventsByPhase(['android_emulator_launch_stop_deferred'])).toBe(1);
    expect(launchStopPayloads('android_emulator_launch_stop_deferred')).toEqual([
      {
        pid: 4242,
        device: 'Pixel_9',
        reason: 'serial-unnamed',
        bootFailureReason: 'request_canceled',
      },
    ]);
  });
});

function stoppedAvd(): DeviceInfo {
  return {
    platform: 'android',
    id: 'Pixel_9',
    name: 'Pixel_9',
    kind: 'emulator',
    target: 'mobile',
    booted: false,
  };
}

function runningEmulator(): DeviceInfo {
  return { ...stoppedAvd(), id: 'emulator-5554' };
}
