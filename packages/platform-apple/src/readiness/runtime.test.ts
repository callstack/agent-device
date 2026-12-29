import { expect, test, vi } from 'vitest';
import type { DeviceBootPerformance } from '@agent-device/contracts/device-boot';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import {
  countDiagnosticEventsByPhase,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { platformRuntimeHostFixture } from '../runtime.fixtures.ts';
import { ensureAppleReady } from './runtime.ts';

test('recent native boot observation avoids a duplicate simulator listing', async () => {
  const run = vi.fn(async () => ({
    stdout: JSON.stringify({ devices: { ios: [{ udid: 'sim-1', state: 'Booted' }] } }),
    stderr: '',
    exitCode: 0,
  }));
  const markBooted = vi.fn();
  const keepHot = vi.fn();
  const host = platformRuntimeHostFixture();

  await ensureAppleReady(
    {
      ...host,
      appleTools: { ...host.appleTools, run },
      deviceReadiness: {
        ...host.deviceReadiness,
        appleAutomation: {
          keepHot,
          markBooted,
          wasRecentlyObservedBooted: vi.fn(async () => true),
        },
      },
    },
    simulator({ booted: true }),
    new AbortController().signal,
  );

  expect(run).not.toHaveBeenCalled();
  expect(markBooted).not.toHaveBeenCalled();
  expect(keepHot).toHaveBeenCalledOnce();
});

test('plain device boot state does not bypass native readiness observation', async () => {
  const run = vi.fn(async () => ({
    stdout: JSON.stringify({ devices: { ios: [{ udid: 'sim-1', state: 'Booted' }] } }),
    stderr: '',
    exitCode: 0,
  }));
  const host = platformRuntimeHostFixture();

  await ensureAppleReady(
    {
      ...host,
      appleTools: { ...host.appleTools, run },
      deviceReadiness: {
        ...host.deviceReadiness,
        appleAutomation: {
          keepHot: vi.fn(),
          markBooted: vi.fn(),
          wasRecentlyObservedBooted: vi.fn(async () => false),
        },
      },
    },
    simulator({ booted: true }),
    new AbortController().signal,
  );

  expect(run).toHaveBeenCalledOnce();
});

test('failed recent-observation lookup falls back to native simulator listing', async () => {
  const run = vi.fn(async () => ({
    stdout: JSON.stringify({ devices: { ios: [{ udid: 'sim-1', state: 'Booted' }] } }),
    stderr: '',
    exitCode: 0,
  }));
  const host = platformRuntimeHostFixture();

  await ensureAppleReady(
    {
      ...host,
      appleTools: { ...host.appleTools, run },
      deviceReadiness: {
        ...host.deviceReadiness,
        appleAutomation: {
          ...host.deviceReadiness.appleAutomation,
          wasRecentlyObservedBooted: vi.fn(async () => {
            throw new Error('memo unavailable');
          }),
        },
      },
    },
    simulator({ booted: true }),
    new AbortController().signal,
  );

  expect(run).toHaveBeenCalledOnce();
});

test('cancellation interrupts simulator bootstatus and awaits cleanup only for the request boot', async () => {
  const controller = new AbortController();
  const keepHot = vi.fn();
  const calls: string[][] = [];
  const shutdown = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const bootstatus = Promise.withResolvers<void>();
  const run: PlatformRuntimeHost['appleTools']['run'] = vi.fn(async (request, signal) => {
    calls.push([...request.args]);
    if (request.args.includes('list')) {
      return {
        stdout: JSON.stringify({ devices: { ios: [{ udid: 'sim-1', state: 'Shutdown' }] } }),
        stderr: '',
        exitCode: 0,
      };
    }
    if (request.args.includes('shutdown')) {
      started.resolve();
      await shutdown.promise;
    }
    if (request.args.includes('bootstatus')) {
      return await new Promise<never>((_, reject) => {
        bootstatus.resolve();
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  const host = {
    ...platformRuntimeHostFixture(),
    appleTools: {
      isXcrunAvailable: async () => true,
      run,
    },
    deviceReadiness: {
      ...platformRuntimeHostFixture().deviceReadiness,
      appleAutomation: {
        keepHot,
        markBooted: vi.fn(),
        wasRecentlyObservedBooted: vi.fn(async () => false),
      },
    },
  } satisfies PlatformRuntimeHost;

  const pending = ensureAppleReady(host, simulator(), controller.signal);
  await bootstatus.promise;
  const reason = new Error('cancel boot');
  controller.abort(reason);

  const rejected = vi.fn();
  const observed = pending.catch(rejected);
  await started.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(rejected).not.toHaveBeenCalled();
  shutdown.reject(new Error('shutdown failed'));
  await observed;
  expect(rejected).toHaveBeenCalledWith(reason);
  expect(calls.filter((args) => args.includes('shutdown'))).toHaveLength(1);
  expect(keepHot).toHaveBeenCalledOnce();
});

test('a startup deadline is one budget shared by simctl boot and bootstatus, and its expiry reports boot_timeout while the Simulator keeps booting', async () => {
  vi.useFakeTimers();
  try {
    const startedAtMs = 1_000_000;
    vi.setSystemTime(startedAtMs);
    const { host, calls } = coldSimulatorHost({
      onBoot: () => vi.setSystemTime(startedAtMs + 2_000),
      onBootstatus: () => {
        vi.setSystemTime(startedAtMs + 30_000);
        throw new Error('xcrun timed out after 28000ms');
      },
    });

    await expect(
      ensureAppleReady(host, simulator(), new AbortController().signal, {
        deadlineAtMs: startedAtMs + 30_000,
      }),
    ).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: { reason: 'boot_timeout', deviceId: 'sim-1' },
    });

    expect(calls.find((call) => call.args.includes('boot'))?.timeoutMs).toBe(30_000);
    expect(calls.find((call) => call.args.includes('bootstatus'))?.timeoutMs).toBe(28_000);
    // A deadline is not a cancellation: the boot it started is left to finish.
    expect(calls.some((call) => call.args.includes('shutdown'))).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test('a bootstatus that exits only after the deadline is a boot_timeout and publishes no readiness', async () => {
  vi.useFakeTimers();
  try {
    const startedAtMs = 1_000_000;
    vi.setSystemTime(startedAtMs);
    const { host, calls, markBooted } = coldSimulatorHost({
      onBoot: () => vi.setSystemTime(startedAtMs + 2_000),
      onBootstatus: () => vi.setSystemTime(startedAtMs + 31_000),
    });

    await expect(
      ensureAppleReady(host, simulator(), new AbortController().signal, {
        deadlineAtMs: startedAtMs + 30_000,
      }),
    ).rejects.toMatchObject({ details: { reason: 'boot_timeout', deviceId: 'sim-1' } });

    expect(calls.map((call) => simctlVerb(call.args))).toEqual(['list', 'boot', 'bootstatus']);
    expect(markBooted).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test('a cold boot ends at bootstatus: one listing, one boot, one bootstatus, then the readied device', async () => {
  const { host, calls, markBooted, showSimulator } = coldSimulatorHost({});
  const original = simulator();

  const readied = await ensureAppleReady(host, original, new AbortController().signal);

  expect(calls.map((call) => simctlVerb(call.args))).toEqual(['list', 'boot', 'bootstatus']);
  expect(showSimulator).toHaveBeenCalledOnce();
  expect(markBooted).toHaveBeenCalledOnce();
  expect(readied).toEqual({ ...original, booted: true });
  expect(original.booted).toBe(false);
});

test('a failed boot keeps the simctl stderr for the error and publishes no readiness', async () => {
  const stderr = 'Unable to boot device in current state: Creating';
  const { host, calls, markBooted } = coldSimulatorHost({
    bootFailure: { stderr, exitCode: 149 },
  });

  await expect(
    ensureAppleReady(host, simulator(), new AbortController().signal),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: 'simctl boot failed',
    details: { stderr, exitCode: 149, processExitError: true },
  });

  expect(calls.map((call) => simctlVerb(call.args))).toEqual(['list', 'boot']);
  expect(markBooted).not.toHaveBeenCalled();
});

test('a failed bootstatus publishes no readiness and returns no device', async () => {
  const { host, markBooted } = coldSimulatorHost({ bootstatusExitCode: 1 });

  await expect(
    ensureAppleReady(host, simulator(), new AbortController().signal),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: 'simctl bootstatus failed',
    details: { exitCode: 1, processExitError: true },
  });

  expect(markBooted).not.toHaveBeenCalled();
});

test('a request cancelled while bootstatus runs publishes no readiness', async () => {
  const controller = new AbortController();
  const { host, markBooted } = coldSimulatorHost({
    onBootstatus: () => controller.abort(new Error('cancel boot')),
  });

  await expect(ensureAppleReady(host, simulator(), controller.signal)).rejects.toThrow(
    'cancel boot',
  );

  expect(markBooted).not.toHaveBeenCalled();
});

test('without a startup deadline the boot wait keeps its default budget', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(1_000_000);
    const { host, calls } = coldSimulatorHost({});

    await ensureAppleReady(host, simulator(), new AbortController().signal);

    expect(calls.find((call) => call.args.includes('bootstatus'))?.timeoutMs).toBe(120_000);
  } finally {
    vi.useRealTimers();
  }
});

test('physical readiness forwards the request signal to the focused host port', async () => {
  const host = platformRuntimeHostFixture();
  const ensureConnected = vi.fn(async () => {});
  const controller = new AbortController();
  await ensureAppleReady(
    {
      ...host,
      deviceReadiness: { ...host.deviceReadiness, applePhysical: { ensureConnected } },
    },
    simulator({ kind: 'device' }),
    controller.signal,
  );
  expect(ensureConnected).toHaveBeenCalledWith(expect.anything(), controller.signal);
});

test.each<[string, number, () => Promise<never>]>([
  ['hangs', 0, () => new Promise(() => {})],
  [
    'times out',
    1,
    async () => {
      throw new Error('open timed out after 10000ms');
    },
  ],
])('a boot succeeds while the Simulator window command %s', async (_label, warnings, window) => {
  const { host, markBooted, showSimulator } = coldSimulatorHost({});
  showSimulator.mockImplementation(window);

  await withDiagnosticsScope({}, async () => {
    const readied = await ensureAppleReady(host, simulator(), new AbortController().signal);

    expect(readied.booted).toBe(true);
    expect(markBooted).toHaveBeenCalledOnce();
    expect(showSimulator).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(countDiagnosticEventsByPhase(['ios_simulator_window_failed'])).toBe(warnings),
    );
  });
});

test('canceling the request ends the Simulator window command without a warning', async () => {
  const controller = new AbortController();
  const { host, calls, showSimulator } = coldSimulatorHost({});
  const ended = vi.fn();
  showSimulator.mockImplementation(async (_request?: unknown, signal?: AbortSignal) => {
    await new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true }));
    ended();
    throw new Error('open was canceled');
  });

  await withDiagnosticsScope({}, async () => {
    await ensureAppleReady(host, simulator(), controller.signal);
    controller.abort();
    await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(countDiagnosticEventsByPhase(['ios_simulator_window_failed'])).toBe(0);
    expect(calls.some(({ args }) => args.includes('shutdown'))).toBe(false);
  });
});

test.each([
  { boot: 'a cold boot', state: 'Shutdown', owned: false, own: 1 },
  { boot: 'a cold boot whose caller owns the warmup', state: 'Shutdown', owned: true, own: 0 },
  { boot: 'a booted simulator', state: 'Booted', owned: true, own: 1 },
])('$boot starts one runner warmup', async ({ state, owned, own }) => {
  const { host } = coldSimulatorHost({ initialState: state });
  const onColdBootStart = vi.fn();

  const options = owned ? { onColdBootStart } : {};
  await ensureAppleReady(host, simulator(), new AbortController().signal, options);

  expect(host.deviceReadiness.appleAutomation.keepHot).toHaveBeenCalledTimes(own);
  expect(onColdBootStart).toHaveBeenCalledTimes(1 - own);
});

test('a cold boot reveals Simulator.app without taking focus from the frontmost app', async () => {
  const { host } = coldSimulatorHost({});
  const commandRun = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));

  await ensureAppleReady(
    { ...host, commands: { ...host.commands, run: commandRun } },
    simulator(),
    new AbortController().signal,
  );

  expect(commandRun).toHaveBeenCalledWith(
    expect.objectContaining({ executable: 'open', args: ['-g', '-a', 'Simulator'] }),
    expect.anything(),
  );
});

// --- #4791: the boot step answers for the boot it performed ---
//
// The report is what lets a later plain `close` stop the simulator. These pin each shape of the
// answer against the simctl traffic that produced it.

test('a cold boot reports that this readiness call performed the boot', async () => {
  const { host } = coldSimulatorHost({});
  const reports: DeviceBootPerformance[] = [];

  await ensureAppleReady(host, simulator(), new AbortController().signal, {
    onSimulatorBoot: (report) => reports.push(report),
  });

  expect(reports).toEqual([{ performed: true }]);
});

test('a boot refused as already booted reports no boot and says why', async () => {
  // The foreign-boot race: the listing said Shutdown, and by the time `simctl boot` ran somebody
  // else's boot had won. `ensureBootedSimulator` absorbs the refusal, so this is the only answer
  // that can reach the session.
  const { host } = coldSimulatorHost({
    bootFailure: {
      exitCode: 149,
      stderr: 'Unable to boot device in current state: Booted',
    },
  });
  const reports: DeviceBootPerformance[] = [];

  const readied = await ensureAppleReady(host, simulator(), new AbortController().signal, {
    onSimulatorBoot: (report) => reports.push(report),
  });

  expect(reports).toEqual([{ performed: false, reason: 'already-booted' }]);
  // The open still succeeds: the simulator is up, just not because of this call.
  expect(readied.booted).toBe(true);
});

test('a readiness call that never reaches the boot step reports no boot attempt', async () => {
  // Selection found the simulator already running, so nothing was booted and nothing is owed.
  const run = vi.fn(async () => ({
    stdout: JSON.stringify({ devices: { ios: [{ udid: 'sim-1', state: 'Booted' }] } }),
    stderr: '',
    exitCode: 0,
  }));
  const host = platformRuntimeHostFixture();
  const reports: DeviceBootPerformance[] = [];

  await ensureAppleReady(
    { ...host, appleTools: { ...host.appleTools, run } },
    simulator({ booted: true }),
    new AbortController().signal,
    { onSimulatorBoot: (report) => reports.push(report) },
  );

  expect(reports).toEqual([{ performed: false, reason: 'already-booted' }]);
});

test('a physical device readiness reports no simulator boot attempt', async () => {
  const host = platformRuntimeHostFixture();
  const ensureConnected = vi.fn(async () => {});
  const reports: DeviceBootPerformance[] = [];

  await ensureAppleReady(
    { ...host, deviceReadiness: { ...host.deviceReadiness, applePhysical: { ensureConnected } } },
    simulator({ kind: 'device', booted: true }),
    new AbortController().signal,
    { onSimulatorBoot: (report) => reports.push(report) },
  );

  expect(reports).toEqual([{ performed: false, reason: 'no-boot-attempt' }]);
});

/** A Shutdown Simulator whose boot and bootstatus run the given hooks first. */
function coldSimulatorHost(hooks: {
  onBoot?: () => void;
  onBootstatus?: () => void;
  bootstatusExitCode?: number;
  bootFailure?: { stderr: string; exitCode: number };
  initialState?: string;
}) {
  const calls: Array<{ args: string[]; timeoutMs?: number }> = [];
  let state = hooks.initialState ?? 'Shutdown';
  const run: PlatformRuntimeHost['appleTools']['run'] = vi.fn(async (request) => {
    calls.push({ args: [...request.args], timeoutMs: request.timeoutMs });
    if (request.args.includes('list')) {
      return {
        stdout: JSON.stringify({ devices: { ios: [{ udid: 'sim-1', state }] } }),
        stderr: '',
        exitCode: 0,
      };
    }
    if (request.args.includes('boot')) {
      hooks.onBoot?.();
      if (hooks.bootFailure) return { stdout: '', ...hooks.bootFailure };
      state = 'Booted';
    }
    if (request.args.includes('bootstatus')) {
      hooks.onBootstatus?.();
      return { stdout: '', stderr: '', exitCode: hooks.bootstatusExitCode ?? 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  const markBooted = vi.fn();
  const showSimulator = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
  const base = platformRuntimeHostFixture();
  const host = {
    ...base,
    appleTools: { isXcrunAvailable: async () => true, run },
    commands: { ...base.commands, run: showSimulator },
    deviceReadiness: {
      ...base.deviceReadiness,
      appleAutomation: {
        keepHot: vi.fn(),
        markBooted,
        wasRecentlyObservedBooted: vi.fn(async () => false),
      },
    },
  } satisfies PlatformRuntimeHost;
  return { host, calls, markBooted, showSimulator };
}

function simctlVerb(args: readonly string[]): string {
  return args.find((arg) => ['list', 'boot', 'bootstatus', 'shutdown'].includes(arg)) ?? '';
}

function simulator(overrides: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    platform: 'apple',
    appleOs: 'ios',
    id: 'sim-1',
    name: 'iPhone',
    kind: 'simulator',
    target: 'mobile',
    booted: false,
    ...overrides,
  };
}

test('repeated readiness hits expire and boot an externally stopped simulator', async () => {
  vi.useFakeTimers({ now: 1000 });
  try {
    const {
      markSimulatorBooted,
      wasSimulatorRecentlyObservedBooted,
      SIMULATOR_BOOTED_MEMO_TTL_MS,
    } = await import('../core/simulator.ts');
    let state = 'Booted';
    const calls: string[] = [];
    const base = platformRuntimeHostFixture();
    const host = {
      ...base,
      appleTools: {
        ...base.appleTools,
        run: vi.fn(async (request) => {
          const verb = simctlVerb(request.args);
          calls.push(verb);
          if (verb === 'list')
            return {
              stdout: JSON.stringify({ devices: { ios: [{ udid: 'sim-1', state }] } }),
              stderr: '',
              exitCode: 0,
            };
          if (verb === 'boot') state = 'Booted';
          return { stdout: '', stderr: '', exitCode: 0 };
        }),
      },
      deviceReadiness: {
        ...base.deviceReadiness,
        appleAutomation: {
          keepHot: vi.fn(),
          markBooted: markSimulatorBooted,
          wasRecentlyObservedBooted: async (device) => wasSimulatorRecentlyObservedBooted(device),
        },
      },
    } satisfies PlatformRuntimeHost;
    const ready = () => ensureAppleReady(host, simulator(), new AbortController().signal);
    await ready();
    state = 'Shutdown';
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(SIMULATOR_BOOTED_MEMO_TTL_MS / 4);
      await ready();
    }
    expect(calls).toEqual(['list', 'list', 'boot', 'bootstatus']);
    await ready();
    expect(calls).toHaveLength(4);
  } finally {
    vi.useRealTimers();
  }
});
