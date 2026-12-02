import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { bindAppleApplicationLifecycle } from './lifecycle.ts';
import { coldSimulatorLifecycleHost, simulator } from './lifecycle.fixtures.ts';

const PREPARE_INPUT = { timeoutMs: 100_000, execution: {} } as const;

function bindPrepare(host: Parameters<typeof bindAppleApplicationLifecycle>[0]['host']) {
  return async () =>
    await bindAppleApplicationLifecycle({
      host,
      device: simulator,
      signal: new AbortController().signal,
    }).prepareAppleRunner(PREPARE_INPUT);
}

describe('prepare ios-runner overlaps its own Simulator boot', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => vi.useRealTimers());

  test('a cold prepare starts the artifact build with the boot and reports the boot phase', async () => {
    const events: string[] = [];
    const BOOT_MS = 40;
    const { host, calls, prepareRunner, prewarmRunnerCache } = coldSimulatorLifecycleHost({
      onBoot: () => {
        events.push('boot');
        vi.setSystemTime(Date.now() + BOOT_MS);
      },
    });
    prewarmRunnerCache.mockImplementation(async () => {
      events.push('artifact');
    });
    vi.mocked(host.appleApplications.prepareRunner).mockImplementation(async (_device, input) => {
      events.push(`prepare:${input.timeoutMs}`);
      return { runner: {}, connectMs: 1, healthCheckMs: 1 };
    });

    const keepHot = vi.spyOn(host.deviceReadiness.appleAutomation, 'keepHot');
    const showSimulator = vi.spyOn(host.commands, 'run');

    const result = await bindPrepare(host)();

    // The artifact build is started the moment readiness decides to cold-boot, before the boot
    // command it waits for, so the two proceed in parallel.
    expect(events).toEqual(['artifact', 'boot', expect.stringMatching(/^prepare:/)]);
    // One deadline for both phases: what the runner gets is the budget the boot left.
    const runnerTimeoutMs = Number(events.find((event) => event.startsWith('prepare:'))!.slice(8));
    expect(runnerTimeoutMs).toBe(PREPARE_INPUT.timeoutMs - BOOT_MS);
    expect(showSimulator).not.toHaveBeenCalled();
    expect(keepHot).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.args.includes('bootstatus'))).toHaveLength(1);
    // A prepare that booted the target reports that phase; it is not hidden inside connect.
    expect(result.bootMs).toBe(BOOT_MS);
    expect(prepareRunner).toHaveBeenCalledTimes(1);
  });

  test('a prepare that finds the Simulator booted starts no artifact work and reports no boot phase', async () => {
    const { host, calls, prepareRunner, prewarmRunnerCache } = coldSimulatorLifecycleHost({
      initialState: 'Booted',
    });

    const result = await bindPrepare(host)();

    expect(prewarmRunnerCache).not.toHaveBeenCalled();
    expect(calls.some((call) => call.args.includes('boot'))).toBe(false);
    expect(prepareRunner).toHaveBeenCalledTimes(1);
    expect(result.bootMs).toBeUndefined();
    // With no boot to spend, the runner gets the whole budget.
    expect(vi.mocked(host.appleApplications.prepareRunner).mock.calls[0]![1].timeoutMs).toBe(
      PREPARE_INPUT.timeoutMs,
    );
  });

  test('a boot started elsewhere is excluded from prepare timing', async () => {
    const { host, calls, prewarmRunnerCache } = coldSimulatorLifecycleHost({
      bootAlreadyStarted: true,
    });
    const result = await bindPrepare(host)();

    expect(calls.filter((call) => call.args.includes('bootstatus'))).toHaveLength(1);
    expect(prewarmRunnerCache).toHaveBeenCalledTimes(1);
    expect(result.bootMs).toBeUndefined();
    expect(result.buildOverlappedBoot).toBeUndefined();
  });

  test.each([
    { connectBuildMs: 0, buildMs: 20, overlapped: true },
    { connectBuildMs: 8, buildMs: 8, overlapped: undefined },
  ])(
    'reports overlap only when connect reused the prebuilt artifact ($connectBuildMs ms build)',
    async ({ connectBuildMs, buildMs, overlapped }) => {
      const { host, prewarmRunnerCache } = coldSimulatorLifecycleHost({
        onBoot: () => vi.setSystemTime(1_000_040),
      });
      const xctestrunPath = '/tmp/prepared.xctestrun';
      prewarmRunnerCache.mockResolvedValue({
        xctestrunPath,
        buildMs: 20,
        buildStartedAtMs: 1_000_000,
      });
      vi.mocked(host.appleApplications.prepareRunner).mockResolvedValue({
        runner: {},
        cache: 'exact',
        xctestrunPath,
        buildMs: connectBuildMs,
        connectMs: 5,
        healthCheckMs: 1,
      });

      const result = await bindPrepare(host)();
      expect(result).toMatchObject({ bootMs: 40, buildMs, connectMs: 5 });
      expect(result.buildOverlappedBoot).toBe(overlapped);
    },
  );

  test('failing boot cancels and joins its own pending artifact build', async () => {
    const { host, prepareRunner, prewarmRunnerCache } = coldSimulatorLifecycleHost({
      bootstatusExitCode: 1,
    });
    const aborted = Promise.withResolvers<void>();
    const completeBuild = Promise.withResolvers<void>();
    prewarmRunnerCache.mockImplementation(async (_device, _execution, signal) => {
      signal.addEventListener('abort', () => aborted.resolve(), { once: true });
      await completeBuild.promise;
    });

    let settled = false;
    const prepare = bindPrepare(host)().finally(() => {
      settled = true;
    });
    const check = expect(prepare).rejects.toThrow();
    await aborted.promise;
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(prepareRunner).not.toHaveBeenCalled();
    } finally {
      completeBuild.resolve();
      await check;
    }
  });

  test('failing artifact work does not decide the prepare: its own connect reports the outcome', async () => {
    const { host, prepareRunner, prewarmRunnerCache } = coldSimulatorLifecycleHost();
    prewarmRunnerCache.mockImplementation(async () => {
      throw new Error('fixture build failure');
    });

    const result = await bindPrepare(host)();

    expect(prepareRunner).toHaveBeenCalledTimes(1);
    expect(result.runner).toEqual({});
  });
});
