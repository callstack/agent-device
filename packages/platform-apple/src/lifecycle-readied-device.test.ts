import { expect, test, vi } from 'vitest';
import type { DeviceBootPerformance } from '@agent-device/contracts/device-boot';
import { bindAppleApplicationLifecycle } from './lifecycle.ts';
import { coldSimulatorLifecycleHost, openInput, simulator } from './lifecycle.fixtures.ts';

const shutdownSimulator = { ...simulator, booted: false };
const readiedSimulator = { ...simulator, booted: true };

const prepareOpenInput = {
  target: 'com.example.app',
  hasExistingSession: false,
  surface: 'app' as const,
  prewarmRunnerOnColdBoot: false,
  execution: {},
};

test('an open on a Shutdown Simulator hands the readied device to the interactor and the runner prewarm', async () => {
  const { host, calls, prewarmRunnerSession, resolveInteractor } = coldSimulatorLifecycleHost();
  const signal = new AbortController().signal;
  const lifecycle = bindAppleApplicationLifecycle({ host, device: shutdownSimulator, signal });

  await lifecycle.prepareApplicationOpen(prepareOpenInput);
  await lifecycle.openApplication(openInput());

  expect(resolveInteractor).toHaveBeenCalled();
  expect(resolveInteractor.mock.calls.every(([resolved]) => resolved.booted)).toBe(true);
  expect(prewarmRunnerSession).toHaveBeenCalledWith(readiedSimulator, {}, signal, false, {
    coldBoot: true,
  });
  expect(calls.filter((call) => call.args.includes('bootstatus'))).toHaveLength(1);
  expect(shutdownSimulator.booted).toBe(false);
});

test.each<[string, { cold: boolean; timeoutMs?: number }, number]>([
  ['booted the Simulator', { cold: true }, 480_000],
  ['booted the Simulator with --timeout 100000', { cold: true, timeoutMs: 100_000 }, 100_000],
  ['found the Simulator booted', { cold: false }, 0],
])(
  'an open that %s and never gets a ready runner succeeds in time',
  async (_label, open, waitMs) => {
    vi.useFakeTimers();
    try {
      const { host } = coldSimulatorLifecycleHost();
      const lifecycle = bindAppleApplicationLifecycle({
        host: {
          ...host,
          appleApplications: {
            ...host.appleApplications,
            prewarmRunnerSession: async () => await new Promise<void>(() => {}),
          },
        },
        device: shutdownSimulator,
        signal: new AbortController().signal,
      });
      const execution = open.timeoutMs ? { startupDeadlineAtMs: Date.now() + open.timeoutMs } : {};
      await lifecycle.prepareApplicationOpen({ ...prepareOpenInput, execution });
      // The second preparation finds the Simulator booted, which makes this a warm open.
      if (!open.cold) await lifecycle.prepareApplicationOpen(prepareOpenInput);

      let returned = false;
      const opened = lifecycle.openApplication(openInput()).then(() => {
        returned = true;
      });
      if (waitMs > 0) {
        await vi.advanceTimersByTimeAsync(waitMs - 1_000);
        expect(returned).toBe(false);
      }
      await vi.advanceTimersByTimeAsync(5_000);
      expect(returned).toBe(true);
      await opened;
    } finally {
      vi.useRealTimers();
    }
  },
);

test('explicit runner preparation prepares the readied device and later opens reuse it', async () => {
  const { host, prepareRunner, prewarmRunnerSession } = coldSimulatorLifecycleHost();
  const signal = new AbortController().signal;
  const lifecycle = bindAppleApplicationLifecycle({ host, device: shutdownSimulator, signal });

  await lifecycle.prepareAppleRunner({ timeoutMs: 100_000, execution: {} });
  await lifecycle.openApplication(openInput());

  expect(prepareRunner).toHaveBeenCalledWith(readiedSimulator, expect.anything(), signal);
  expect(prewarmRunnerSession).toHaveBeenCalledWith(readiedSimulator, {}, signal, false);
});

test('a close that readies a Shutdown Simulator hands the readied device to the interactor', async () => {
  const { host, calls, resolveInteractor } = coldSimulatorLifecycleHost();
  const lifecycle = bindAppleApplicationLifecycle({
    host,
    device: shutdownSimulator,
    signal: new AbortController().signal,
  });

  await lifecycle.closeApplication({
    appBundleId: 'com.example.app',
    positionals: ['com.example.app'],
    surface: 'app',
    ensureReady: true,
    execution: {},
  });

  expect(resolveInteractor).toHaveBeenCalledTimes(1);
  expect(resolveInteractor.mock.calls[0]?.[0]).toMatchObject({ booted: true });
  expect(calls.filter((call) => call.args.includes('bootstatus'))).toHaveLength(1);
});

test('a failed preparation leaves the original device bound', async () => {
  const { host, prewarmRunnerSession } = coldSimulatorLifecycleHost({ bootstatusExitCode: 1 });
  const signal = new AbortController().signal;
  const lifecycle = bindAppleApplicationLifecycle({ host, device: shutdownSimulator, signal });

  await expect(lifecycle.prepareApplicationOpen(prepareOpenInput)).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
  });
  await lifecycle.openApplication(openInput());

  expect(prewarmRunnerSession).toHaveBeenCalledWith(shutdownSimulator, {}, signal, false);
});

// --- #4791: the open's preparation carries its own boot report out ---
//
// The routed daemon lane answers the port itself, so only this lane can prove the Apple lifecycle
// actually forwards readiness's answer. Deleting that forwarding must fail here.

test('preparing an open on a Shutdown Simulator reports that its boot step performed the boot', async () => {
  const { host } = coldSimulatorLifecycleHost();
  const lifecycle = bindAppleApplicationLifecycle({
    host,
    device: shutdownSimulator,
    signal: new AbortController().signal,
  });
  const reports: DeviceBootPerformance[] = [];

  await lifecycle.prepareApplicationOpen({
    ...prepareOpenInput,
    onBootPerformance: (report) => reports.push(report),
  });

  expect(reports).toEqual([{ performed: true }]);
});

test('preparing an open whose boot CoreSimulator refuses reports no boot performed', async () => {
  const { host } = coldSimulatorLifecycleHost({
    bootFailure: { exitCode: 149, stderr: 'Unable to boot device in current state: Booted' },
  });
  const lifecycle = bindAppleApplicationLifecycle({
    host,
    device: shutdownSimulator,
    signal: new AbortController().signal,
  });
  const reports: DeviceBootPerformance[] = [];

  await lifecycle.prepareApplicationOpen({
    ...prepareOpenInput,
    onBootPerformance: (report) => reports.push(report),
  });

  // The open still succeeds — the simulator is up, just not because of this call — so the session
  // learns the one thing close needs: this open owns no stop.
  expect(reports).toEqual([{ performed: false, reason: 'already-booted' }]);
});

test('an open that asks for no boot report still prepares', async () => {
  const { host, calls } = coldSimulatorLifecycleHost();
  const lifecycle = bindAppleApplicationLifecycle({
    host,
    device: shutdownSimulator,
    signal: new AbortController().signal,
  });

  await lifecycle.prepareApplicationOpen(prepareOpenInput);

  // Readiness answers whether or not the caller asked, and asking nothing costs the open nothing.
  expect(calls.filter((call) => call.args.includes('bootstatus'))).toHaveLength(1);
});

test('a cancelled runner preparation prepares nothing and leaves the original device bound', async () => {
  const controller = new AbortController();
  const { host, prepareRunner, prewarmRunnerSession } = coldSimulatorLifecycleHost({
    onBootstatus: () => controller.abort(new Error('cancelled')),
  });
  const lifecycle = bindAppleApplicationLifecycle({
    host,
    device: shutdownSimulator,
    signal: controller.signal,
  });

  await expect(lifecycle.prepareAppleRunner({ timeoutMs: 100_000, execution: {} })).rejects.toThrow(
    'cancelled',
  );

  expect(prepareRunner).not.toHaveBeenCalled();
  expect(prewarmRunnerSession).not.toHaveBeenCalled();
});
