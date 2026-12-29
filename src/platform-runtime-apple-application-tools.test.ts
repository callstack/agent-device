import { expect, test, vi } from 'vitest';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { runtimeModule } from '@agent-device/platform-apple';
import { macOsDesktop } from '@agent-device/platform-apple/macos-desktop';
import {
  prepareIosRunner,
  prewarmAppleRunnerCache,
  prewarmIosRunnerSession,
} from '@agent-device/platform-apple/runner/operations';
import { withDiagnosticsScope } from '@agent-device/host-kit/diagnostics';
import {
  clearRequestAbortRegistration,
  markRequestCanceled,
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

async function bindSimulator(signal: AbortSignal, booted: boolean) {
  const keepHotHost = createAppleAutomationKeepHotHost();
  const appleAutomation = { ...keepHotHost, wasRecentlyObservedBooted: async () => booted };
  const run = async () => ({ stdout: '{"devices":{}}', stderr: '', exitCode: 0 });
  const host = {
    appleApplications: createAppleApplicationTools(process.env),
    appleTools: { run },
    commands: { run },
    deviceReadiness: { appleAutomation },
    screenRecording: { apple: { availability: async () => ({ available: true }) } },
    localInteractors: {},
    audioProbe: {},
  };
  const runtime = await runtimeModule.loadRuntime(host as unknown as PlatformRuntimeHost);
  const { operations } = await runtime.bind({
    device: iosSimulator,
    intent: { kind: 'ordinary' },
    scope: { signal } as never,
  });
  return operations;
}

test('the one runner preparation of a cold open keeps running after the request is canceled', async () => {
  vi.mocked(prewarmAppleRunnerCache).mockClear();
  const registration = registerRequestAbort('open-canceled')!;
  const { signal } = registration.controller;
  const execution = { requestId: 'open-canceled' };

  await withDiagnosticsScope({ requestId: 'open-canceled', command: 'open' }, async () => {
    const operations = await bindSimulator(signal, false);
    await operations.prepareApplicationOpen?.({
      target: 'com.example.app',
      hasExistingSession: false,
      surface: 'app',
      prewarmRunnerOnColdBoot: true,
      execution,
    });
  });
  await vi.waitFor(() => expect(prewarmAppleRunnerCache).toHaveBeenCalled());
  markRequestCanceled('open-canceled');
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(prewarmAppleRunnerCache).toHaveBeenCalledExactlyOnceWith(
    iosSimulator,
    expect.objectContaining({ buildRequest: signal, signal: undefined }),
  );
  clearRequestAbortRegistration(registration);
  vi.mocked(prewarmAppleRunnerCache).mockClear();
});

test('a boot and every prewarm build for the request that scheduled them and in its runner log', async () => {
  mockPrewarmIosRunnerSession.mockClear();
  const registration = registerRequestAbort('open-1')!;
  const buildRequest = registration.controller.signal;
  const logPath = '/tmp/runner.log';
  const execution = { requestId: 'open-1', logPath };
  const tools = createAppleApplicationTools(process.env);

  await withDiagnosticsScope(
    { session: 'default', requestId: 'open-1', command: 'boot', runnerLogPath: logPath },
    async () => {
      const operations = await bindSimulator(buildRequest, true);
      await operations.bootTarget?.({});
    },
  );
  const prewarms = [
    tools.prewarmRunnerCache(iosSimulator, execution, buildRequest),
    tools.prewarmRunnerSession(iosSimulator, execution, buildRequest, false),
  ];
  clearRequestAbortRegistration(registration);
  await Promise.all(prewarms);

  const scheduled = expect.objectContaining({ buildRequest, logPath });
  await vi.waitFor(() => expect(prewarmAppleRunnerCache).toHaveBeenCalledTimes(2));
  expect(prewarmAppleRunnerCache).toHaveBeenNthCalledWith(1, iosSimulator, scheduled);
  expect(prewarmAppleRunnerCache).toHaveBeenNthCalledWith(2, iosSimulator, scheduled);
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
