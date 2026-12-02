import { describe, expect, test, vi } from 'vitest';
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

/** Holds the worker without a timer, so elapsed wall-clock advances past whole milliseconds. */
function busyWaitMs(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until);
}

// `prepare ios-runner` during owned setup: the runner artifact build starts while the Simulator
// this command is booting is still booting, and the runner connect then shares the one deadline
// that covered the boot instead of getting the full budget again.
describe('prepare ios-runner overlaps its own Simulator boot', () => {
  test('a cold prepare starts the artifact build with the boot and reports the boot phase', async () => {
    const events: string[] = [];
    const BOOT_MS = 40;
    const { host, calls, prepareRunner } = coldSimulatorLifecycleHost({
      onBoot: () => {
        events.push('boot');
        // The fixture's tool calls resolve at once, so the boot is held long enough that the
        // budget the runner receives is measurably the one the boot left behind.
        busyWaitMs(BOOT_MS);
      },
    });
    host.appleApplications.prewarmRunnerCache = vi.fn(async () => {
      events.push('artifact');
    });
    vi.mocked(host.appleApplications.prepareRunner).mockImplementation(async (_device, input) => {
      events.push(`prepare:${input.timeoutMs}`);
      return { runner: {}, connectMs: 1, healthCheckMs: 1 };
    });

    const result = await bindPrepare(host)();

    // The artifact build is started the moment readiness decides to cold-boot, before the boot
    // command it waits for, so the two proceed in parallel.
    expect(events).toEqual(['artifact', 'boot', expect.stringMatching(/^prepare:/)]);
    // One deadline for both phases: what the runner gets is the budget the boot left.
    const runnerTimeoutMs = Number(events.find((event) => event.startsWith('prepare:'))!.slice(8));
    expect(runnerTimeoutMs).toBeGreaterThan(0);
    expect(runnerTimeoutMs).toBeLessThanOrEqual(PREPARE_INPUT.timeoutMs - BOOT_MS);
    expect(calls.filter((call) => call.args.includes('bootstatus'))).toHaveLength(1);
    // A prepare that booted the target reports that phase; it is not hidden inside connect.
    expect(result.bootMs).toBeGreaterThanOrEqual(BOOT_MS);
    expect(prepareRunner).toHaveBeenCalledTimes(1);
  });

  test('a prepare that finds the Simulator booted starts no artifact work and reports no boot phase', async () => {
    const { host, calls, prepareRunner } = coldSimulatorLifecycleHost({ initialState: 'Booted' });
    const prewarmRunnerCache = vi.fn(async () => {});
    host.appleApplications.prewarmRunnerCache = prewarmRunnerCache;

    const result = await bindPrepare(host)();

    expect(prewarmRunnerCache).not.toHaveBeenCalled();
    expect(calls.some((call) => call.args.includes('boot'))).toBe(false);
    expect(prepareRunner).toHaveBeenCalledTimes(1);
    expect(result.bootMs).toBeUndefined();
    // With no boot to spend, the runner gets the whole budget.
    expect(prepareRunner.mock.calls[0]![1].timeoutMs).toBe(PREPARE_INPUT.timeoutMs);
  });

  test('failing artifact work does not decide the prepare: its own connect reports the outcome', async () => {
    const { host, prepareRunner } = coldSimulatorLifecycleHost();
    host.appleApplications.prewarmRunnerCache = vi.fn(async () => {
      throw new Error('fixture build failure');
    });

    const result = await bindPrepare(host)();

    expect(prepareRunner).toHaveBeenCalledTimes(1);
    expect(result.runner).toEqual({});
  });
});
