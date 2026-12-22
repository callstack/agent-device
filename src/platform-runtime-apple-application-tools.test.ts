import { expect, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { macOsDesktop } from '@agent-device/platform-apple/macos-desktop';
import {
  prepareIosRunner,
  prewarmAppleRunnerCache,
  prewarmIosRunnerSession,
} from '@agent-device/platform-apple/runner/operations';
import { withDiagnosticsScope } from '@agent-device/host-kit/diagnostics';
import {
  clearRequestAbortRegistration,
  registerRequestAbort,
} from '@agent-device/host-kit/request';
import { createAppleApplicationTools } from './platform-runtime-apple-application-tools.ts';
import { createAppleAutomationKeepHotHost } from './platform-runtime-apple-automation-keep-hot.ts';

vi.mock('@agent-device/platform-apple/macos-desktop', () => {
  const operations = { frontmostApp: vi.fn(), runAlertAction: vi.fn() };
  return { macOsDesktop: async () => operations };
});
vi.mock('@agent-device/platform-apple/runner/operations', () => ({
  prepareIosRunner: vi.fn(async () => ({
    runner: { currentUptimeMs: 42 },
    connectMs: 3,
    healthCheckMs: 3,
  })),
  prewarmIosRunnerSession: vi.fn(async () => {}),
  prewarmAppleRunnerCache: vi.fn(async () => {}),
}));

const mockResolveFrontmostMacOsApp = vi.mocked((await macOsDesktop()).frontmostApp);
const mockPrepareIosRunner = vi.mocked(prepareIosRunner);
const mockPrewarmIosRunnerSession = vi.mocked(prewarmIosRunnerSession);

const iosSimulator: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'sim-1',
  name: 'iPhone 17 Pro',
  kind: 'simulator',
  booted: true,
};

const macOsDevice: DeviceInfo = {
  platform: 'apple',
  appleOs: 'macos',
  id: 'host-macos-local',
  name: 'Host Mac',
  kind: 'device',
  target: 'desktop',
  booted: true,
};

test('the runner session prewarm forwards the request execution, signal, and error policy to the runner module', async () => {
  const signal = new AbortController().signal;

  await createAppleApplicationTools(process.env).prewarmRunnerSession(
    iosSimulator,
    { requestId: 'req-1', logPath: '/tmp/daemon.log', verbose: true },
    signal,
    false,
  );

  expect(mockPrewarmIosRunnerSession).toHaveBeenCalledExactlyOnceWith(
    iosSimulator,
    expect.objectContaining({
      requestId: 'req-1',
      logPath: '/tmp/daemon.log',
      verbose: true,
      propagateError: false,
      signal,
    }),
  );
});

test('every prewarm names the request that scheduled it, even when that request ends first', async () => {
  mockPrewarmIosRunnerSession.mockClear();
  const registration = registerRequestAbort('open-1')!;
  const buildRequest = registration.controller.signal;
  const log = { logPath: '/tmp/runner.log', traceLogPath: '/tmp/trace.log', verbose: true };
  const execution = { requestId: 'open-1', ...log };
  const tools = createAppleApplicationTools(process.env);

  await withDiagnosticsScope(
    { session: 'default', requestId: 'open-1', command: 'open' },
    async () => {
      createAppleAutomationKeepHotHost().keepHot(iosSimulator, log);
    },
  );
  const prewarms = [
    tools.prewarmRunnerCache(iosSimulator, execution, buildRequest),
    tools.prewarmRunnerSession(iosSimulator, execution, buildRequest, false),
  ];
  clearRequestAbortRegistration(registration);
  await Promise.all(prewarms);

  const scheduled = expect.objectContaining({ buildRequest, ...log });
  await vi.waitFor(() => expect(prewarmAppleRunnerCache).toHaveBeenCalledTimes(2));
  expect(vi.mocked(prewarmAppleRunnerCache).mock.calls).toEqual([
    [iosSimulator, scheduled],
    [iosSimulator, scheduled],
  ]);
  expect(mockPrewarmIosRunnerSession).toHaveBeenCalledExactlyOnceWith(iosSimulator, scheduled);
});

test('preparing the runner spends the requested budget on stale-bundle cleanup, build, health, and startup', async () => {
  const signal = new AbortController().signal;

  const result = await createAppleApplicationTools(process.env).prepareRunner(
    iosSimulator,
    {
      timeoutMs: 240_000,
      execution: { requestId: 'prepare-request', logPath: '/tmp/state/runner.log' },
    },
    signal,
  );

  expect(result).toEqual({ runner: { currentUptimeMs: 42 }, connectMs: 3, healthCheckMs: 3 });
  expect(mockPrepareIosRunner).toHaveBeenCalledExactlyOnceWith(
    iosSimulator,
    expect.objectContaining({
      cleanStaleBundles: true,
      requestId: 'prepare-request',
      logPath: '/tmp/state/runner.log',
      buildTimeoutMs: 240_000,
      healthTimeoutMs: 240_000,
      startupTimeoutMs: 240_000,
      prepareDeadline: expect.objectContaining({
        elapsedMs: expect.any(Function),
        isExpired: expect.any(Function),
        remainingMs: expect.any(Function),
      }),
      signal,
    }),
  );
});

test('a macOS frontmost-app open resolves the identity of the frontmost application', async () => {
  mockResolveFrontmostMacOsApp.mockResolvedValueOnce({
    bundleId: 'com.apple.TextEdit',
    appName: 'TextEdit',
    pid: 123,
  });

  await expect(
    createAppleApplicationTools(process.env).resolveOpenTarget(macOsDevice, {
      surface: 'frontmost-app',
      currentAppBundleId: 'com.apple.TextEdit',
    }),
  ).resolves.toEqual({ appBundleId: 'com.apple.TextEdit', appName: 'TextEdit' });
  expect(mockResolveFrontmostMacOsApp).toHaveBeenCalledOnce();
});
