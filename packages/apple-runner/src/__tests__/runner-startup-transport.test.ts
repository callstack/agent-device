import { afterEach, beforeEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import type { ExecBackgroundResult } from '@agent-device/host-kit/command';
import { appleRunnerTestHost } from '../test-host.ts';
import {
  AppError,
  createRequestCanceledError,
  isRequestCanceledError,
} from '@agent-device/kernel/errors';
import { RunnerCommandAccounting, type RunnerSession } from '../runner-session-types.ts';
import {
  iosDevice,
  iosSimulator,
  RUNNER_ENDPOINT_FIXTURE,
  runnerTransportResponse,
  stubSuccessfulFetch,
  usbmuxDeviceUnattachedError,
  xctestIosDevice,
} from './runner-transport.fixtures.ts';

const { mockRunCmd, mockUsbmuxPostCommand } = vi.hoisted(() => ({
  mockRunCmd: vi.fn(),
  mockUsbmuxPostCommand: vi.fn(),
}));

vi.mock('../runner-usbmux.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runner-usbmux.ts')>();
  return {
    ...actual,
    usbmuxRunnerTransport: {
      postCommand: mockUsbmuxPostCommand,
    },
  };
});

import fs from 'node:fs';
import path from 'node:path';
import {
  classifyRunnerStartupFailure,
  isRetryableRunnerError,
  shouldRebuildCachedRunnerArtifact,
  shouldRestartRunnerBeforeCommandSend,
  shouldRetryRunnerConnectError,
} from '../runner-error-classification.ts';
import { runnerLaunchLogClassificationDetails } from '../runner-device-set.ts';
import { clearDeviceTunnelIpCache } from '../runner-command-route.ts';
import { readRunnerLogTail } from '../runner-io.ts';
import { resolveRunnerEarlyExitHint, waitForRunner } from '../runner-startup-transport.ts';
import { mkdtempForTestSync } from './tmp-dir.ts';
import { makeRunnerSession } from './runner-session-fixtures.ts';
import { buildFixtureById } from './runner-startup-failure-fixtures.ts';

beforeEach(() => {
  clearDeviceTunnelIpCache();
  mockRunCmd.mockReset();
  mockUsbmuxPostCommand.mockReset();
  mockUsbmuxPostCommand.mockResolvedValue(runnerTransportResponse());
  // mockRunCmd stands in for the physical-device tunnel lookup (control.resolveTunnel, reached
  // through host.resolveIosPhysicalDeviceControl). Backend classification (coredevice vs xctest)
  // stays the real implementation; only resolveTunnel is faked.
  appleRunnerTestHost.update({
    resolveIosPhysicalDeviceControl: (device) => ({
      ...appleRunnerTestHost.defaults().resolveIosPhysicalDeviceControl(device),
      resolveTunnel: mockRunCmd,
    }),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test.each(['process exit', 'launch log'] as const)(
  'forwarding failure does not hide a confirmed runner %s',
  async (failure) => {
    const session = makeRunnerSession({
      device: iosSimulator,
      state: 'starting',
      readLogTail: () =>
        failure === 'launch log'
          ? buildFixtureById('simulator-service-hub-bless-refused').output
          : '',
      endpoint: {
        ...RUNNER_ENDPOINT_FIXTURE,
        http: { url: 'https://instance.invalid/command' },
      },
    });
    vi.stubGlobal('fetch', async () => {
      if (failure === 'process exit') session.launch.local!.child!.exitCode = 65;
      return new Response('Bad Gateway', { status: 502 });
    });
    await assert.rejects(
      waitForRunner(iosSimulator, session.endpoint, { command: 'uptime' }, undefined, 100, session),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        if (failure === 'process exit') {
          assert.equal(error.details?.runnerConnectFailureReason, 'xcodebuild_exited_early');
        } else {
          assert.equal(error.details?.reason, 'simulator_service_hub_unavailable');
        }
        return true;
      },
    );
  },
);

test('stops connect retries and reports early exit when child process is terminated by signal (#4265)', async () => {
  const session = makeRunnerSession({
    device: iosSimulator,
    state: 'starting',
    endpoint: {
      ...RUNNER_ENDPOINT_FIXTURE,
      http: { url: 'https://instance.invalid/command' },
    },
  });
  let attempts = 0;
  vi.stubGlobal('fetch', async () => {
    attempts++;
    session.launch.local!.child!.exitCode = null;
    session.launch.local!.child!.signalCode = 'SIGTERM';
    return new Response('Bad Gateway', { status: 502 });
  });
  let rejectedError: unknown;
  await assert.rejects(
    waitForRunner(iosSimulator, session.endpoint, { command: 'uptime' }, undefined, 1000, session),
    (error: unknown) => {
      rejectedError = error;
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.runnerConnectFailureReason, 'xcodebuild_exited_early');
      return true;
    },
  );
  assert.equal(attempts, 1, `Expected exactly 1 attempt before retry stopped`);
  assert.equal(shouldRetryRunnerConnectError(rejectedError), false);
});

test.each(['draining', 'stopped'] as const)(
  'stops connect retries and reports session terminal error when session state transitions to %s (#4265)',
  async (terminalState) => {
    const session = makeRunnerSession({
      device: iosSimulator,
      state: 'starting',
      endpoint: {
        ...RUNNER_ENDPOINT_FIXTURE,
        http: { url: 'https://instance.invalid/command' },
      },
    });
    let attempts = 0;
    vi.stubGlobal('fetch', async () => {
      attempts++;
      session.state = terminalState;
      return new Response('Bad Gateway', { status: 502 });
    });
    let rejectedError: unknown;
    await assert.rejects(
      waitForRunner(
        iosSimulator,
        session.endpoint,
        { command: 'uptime' },
        undefined,
        1000,
        session,
      ),
      (error: unknown) => {
        rejectedError = error;
        assert.ok(error instanceof AppError);
        assert.equal(error.details?.runnerConnectFailureReason, `runner_session_${terminalState}`);
        return true;
      },
    );
    assert.equal(attempts, 1, `Expected exactly 1 attempt before retry stopped`);
    assert.equal(shouldRetryRunnerConnectError(rejectedError), false);
  },
);

test.each(['draining', 'stopped'] as const)(
  'immediately fails connect without retrying when session is already %s (#4265)',
  async (terminalState) => {
    const session = makeRunnerSession({
      device: iosSimulator,
      state: terminalState,
      endpoint: {
        ...RUNNER_ENDPOINT_FIXTURE,
        http: { url: 'https://instance.invalid/command' },
      },
    });
    let fetchCalls = 0;
    vi.stubGlobal('fetch', async () => {
      fetchCalls++;
      return new Response('OK', { status: 200 });
    });
    let rejectedError: unknown;
    await assert.rejects(
      waitForRunner(
        iosSimulator,
        session.endpoint,
        { command: 'uptime' },
        undefined,
        1000,
        session,
      ),
      (error: unknown) => {
        rejectedError = error;
        assert.ok(error instanceof AppError);
        assert.equal(error.details?.runnerConnectFailureReason, `runner_session_${terminalState}`);
        return true;
      },
    );
    assert.equal(fetchCalls, 0, `Expected 0 fetch calls for already-terminal session`);
    assert.equal(shouldRetryRunnerConnectError(rejectedError), false);
  },
);

test('waitForRunner propagates request cancellation without fallback', async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(
    () =>
      waitForRunner(
        iosSimulator,
        RUNNER_ENDPOINT_FIXTURE,
        { command: 'snapshot' },
        undefined,
        5_000,
        undefined,
        signal,
      ),
    (error: unknown) => {
      assert.equal(error instanceof AppError, true);
      const appError = error as AppError;
      assert.equal(appError.code, 'COMMAND_FAILED');
      assert.equal(appError.message, 'request canceled');
      assert.equal(appError.message.includes('Runner did not accept connection'), false);
      return true;
    },
  );
});

test('waitForRunner discloses whether a canceled command could have been written', async () => {
  const canceledBeforeAnyAttempt = AbortSignal.abort(createRequestCanceledError());
  await assert.rejects(
    () =>
      waitForRunner(
        iosSimulator,
        RUNNER_ENDPOINT_FIXTURE,
        { command: 'snapshot' },
        undefined,
        5_000,
        undefined,
        canceledBeforeAnyAttempt,
      ),
    (error: unknown) =>
      isRequestCanceledError(error) && (error as AppError).details?.dispatched === 'no',
  );

  const controller = new AbortController();
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          controller.abort(createRequestCanceledError());
        }),
    ),
  );
  await assert.rejects(
    () =>
      waitForRunner(
        iosSimulator,
        RUNNER_ENDPOINT_FIXTURE,
        { command: 'snapshot' },
        undefined,
        5_000,
        undefined,
        controller.signal,
      ),
    (error: unknown) =>
      isRequestCanceledError(error) && (error as AppError).details?.dispatched === 'unknown',
  );
});

function refusedConnect(): Error {
  return Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8100'), { code: 'ECONNREFUSED' });
}

function canceledWithDispatch(dispatched: string) {
  return (error: unknown) =>
    isRequestCanceledError(error) && (error as AppError).details?.dispatched === dispatched;
}

test('waitForRunner keeps no when usbmux is canceled while it is still connecting', async () => {
  const controller = new AbortController();
  mockUsbmuxPostCommand.mockImplementation(async () => {
    controller.abort(createRequestCanceledError());
    throw createRequestCanceledError({ dispatched: 'no' });
  });

  await assert.rejects(
    () =>
      waitForRunner(
        xctestIosDevice,
        RUNNER_ENDPOINT_FIXTURE,
        { command: 'snapshot' },
        undefined,
        5_000,
        undefined,
        controller.signal,
      ),
    canceledWithDispatch('no'),
  );
});

test('waitForRunner keeps no when a canceled network attempt was refused', async () => {
  const controller = new AbortController();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      controller.abort(createRequestCanceledError());
      throw refusedConnect();
    }),
  );

  await assert.rejects(
    () =>
      waitForRunner(
        iosSimulator,
        RUNNER_ENDPOINT_FIXTURE,
        { command: 'snapshot' },
        undefined,
        5_000,
        undefined,
        controller.signal,
      ),
    canceledWithDispatch('no'),
  );
});

test('waitForRunner reuses cached physical-device tunnel IP across commands', async () => {
  mockUsbmuxPostCommand.mockRejectedValue(usbmuxDeviceUnattachedError());
  stubSuccessfulFetch();
  mockRunCmd.mockResolvedValue({ tunnelIp: 'fd00::123' });

  await waitForRunner(
    iosDevice,
    RUNNER_ENDPOINT_FIXTURE,
    { command: 'snapshot' },
    undefined,
    5_000,
  );
  await waitForRunner(
    iosDevice,
    RUNNER_ENDPOINT_FIXTURE,
    { command: 'snapshot' },
    undefined,
    5_000,
  );

  assert.equal(mockRunCmd.mock.calls.length, 1);
  const fetchCalls = vi.mocked(fetch).mock.calls;
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0]?.[0], 'http://[fd00::123]:8100/command');
  assert.equal(fetchCalls[1]?.[0], 'http://[fd00::123]:8100/command');
});

test('waitForRunner never dials this Mac for a device whose tunnel IP is unknown', async () => {
  mockUsbmuxPostCommand.mockRejectedValue(usbmuxDeviceUnattachedError());
  stubSuccessfulFetch();
  mockRunCmd.mockResolvedValue({ tunnelIp: null });

  await assert.rejects(
    () =>
      waitForRunner(iosDevice, RUNNER_ENDPOINT_FIXTURE, { command: 'snapshot' }, undefined, 100),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.url, null);
      return true;
    },
  );

  // The lookup stays request-local: one devicectl probe, however many attempts the loop makes.
  assert.equal(mockRunCmd.mock.calls.length, 1);
  assert.equal(vi.mocked(fetch).mock.calls.length, 0);
});

test('waitForRunner refuses a runner that does not declare its token rule', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{"ok":true}')),
  );

  const error = await waitForRunner(
    iosSimulator,
    RUNNER_ENDPOINT_FIXTURE,
    { command: 'uptime' },
    undefined,
    5_000,
  ).catch((error: unknown) => error);

  assert.ok(error instanceof AppError);
  assert.equal(error.details?.reason, 'runner_token_unsupported');
  assert.equal(vi.mocked(fetch).mock.calls.length, 1);
  const init = vi.mocked(fetch).mock.calls[0]?.[1];
  assert.equal(
    new Headers(init?.headers).get('X-Agent-Device-Runner-Token'),
    'runner-token-fixture',
  );
  assert.equal(init?.redirect, 'error');
});

test('waitForRunner types a simulator runner that never accepts as a refused connection', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

  await assert.rejects(
    () =>
      waitForRunner(iosSimulator, RUNNER_ENDPOINT_FIXTURE, { command: 'uptime' }, undefined, 100),
    (error: unknown) => {
      const appError = error as AppError;
      assert.equal(appError.message, 'Runner did not accept connection');
      assert.equal(appError.details?.runnerConnectFailureReason, 'runner_connect_refused');
      return true;
    },
  );
});

test('waitForRunner discloses no when the runner exited before any attempt could write', async () => {
  const session: RunnerSession = makeRunnerSession({
    ...makeReadyRunnerSession(),
    device: iosDevice,
    deviceId: iosDevice.id,
    child: { pid: 1234, exitCode: 65 } as ExecBackgroundResult['child'],
  });
  await assert.rejects(
    () =>
      waitForRunner(
        iosDevice,
        RUNNER_ENDPOINT_FIXTURE,
        { command: 'tap', x: 1, y: 1 },
        undefined,
        100,
        session,
      ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.message, 'Runner did not accept connection (xcodebuild exited early)');
      assert.equal(error.details?.dispatched, 'no');
      return true;
    },
  );
  assert.equal(mockUsbmuxPostCommand.mock.calls.length, 0);
});

test('waitForRunner discloses unknown when an attempt may have written before it gave up', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockRejectedValue(new AppError('COMMAND_FAILED', 'Runner command deadline exceeded')),
  );

  await assert.rejects(
    () =>
      waitForRunner(
        iosSimulator,
        RUNNER_ENDPOINT_FIXTURE,
        { command: 'tap', x: 1, y: 1 },
        undefined,
        100,
      ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.dispatched, 'unknown');
      return true;
    },
  );
  assert.equal(mockRunCmd.mock.calls.length, 0);
});

test('waitForRunner wakes a simulator startup retry when the listener reports ready', async () => {
  vi.useFakeTimers();
  const readiness = new AbortController();
  const session: RunnerSession = {
    ...makeReadyRunnerSession(),
    state: 'starting',
    startupRetryWake: readiness.signal,
  };
  let fetchAttempts = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      fetchAttempts += 1;
      if (fetchAttempts === 1) throw new Error('ECONNREFUSED');
      return runnerTransportResponse();
    }),
  );

  const response = waitForRunner(
    iosSimulator,
    RUNNER_ENDPOINT_FIXTURE,
    { command: 'uptime' },
    undefined,
    5_000,
    session,
  );
  try {
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(fetchAttempts, 1);
    readiness.abort();
    assert.equal((await response).status, 200);
    assert.equal(fetchAttempts, 2);
  } finally {
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  }
});

test('waitForRunner refreshes a cached tunnel IP that stopped answering', async () => {
  mockUsbmuxPostCommand.mockRejectedValue(usbmuxDeviceUnattachedError());
  const tunnelIps = ['fd00::123', 'fd00::456'];
  mockRunCmd.mockImplementation(async () => ({ tunnelIp: tunnelIps.shift() ?? null }));
  let staleTunnelFailed = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === 'http://[fd00::123]:8100/command' && staleTunnelFailed) {
        throw new Error('stale tunnel');
      }
      if (url === 'http://[fd00::123]:8100/command') {
        staleTunnelFailed = true;
      }
      return runnerTransportResponse();
    }),
  );

  await waitForRunner(
    iosDevice,
    RUNNER_ENDPOINT_FIXTURE,
    { command: 'snapshot' },
    undefined,
    5_000,
  );
  await waitForRunner(
    iosDevice,
    RUNNER_ENDPOINT_FIXTURE,
    { command: 'snapshot' },
    undefined,
    5_000,
  );
  await waitForRunner(
    iosDevice,
    RUNNER_ENDPOINT_FIXTURE,
    { command: 'snapshot' },
    undefined,
    5_000,
  );

  const fetchCalls = vi.mocked(fetch).mock.calls.map(([input]) => String(input));
  assert.equal(mockRunCmd.mock.calls.length, 2);
  assert.deepEqual(fetchCalls, [
    'http://[fd00::123]:8100/command',
    'http://[fd00::123]:8100/command',
    'http://[fd00::456]:8100/command',
    'http://[fd00::456]:8100/command',
  ]);
});

test('waitForRunner preserves xcodebuild diagnostics when the runner exits during the final probe', async () => {
  // Production shape since #2681: xcodebuild appends its own output to the session log, and the
  // exec result carries nothing, so the log is what the early-exit error can quote.
  const runnerLogPath = path.join(mkdtempForTestSync('runner-early-exit-'), 'runner.log');
  fs.writeFileSync(
    runnerLogPath,
    'The application could not be launched because the Developer App Certificate is not trusted.\n',
  );
  const session: RunnerSession = makeRunnerSession({
    sessionId: 'starting-device-session',
    device: xctestIosDevice,
    deviceId: xctestIosDevice.id,
    endpoint: { port: 8100, token: 'runner-token-fixture' },
    xctestrunPath: '/tmp/runner.xctestrun',
    jsonPath: '/tmp/runner.json',
    runnerLogPath,
    readLogTail: (maxBytes) =>
      readRunnerLogTail({ logPath: runnerLogPath, startOffset: 0 }, maxBytes),
    testPromise: Promise.resolve({ exitCode: 65, stdout: '', stderr: '' }),
    child: { pid: 1234, exitCode: null } as ExecBackgroundResult['child'],
    state: 'starting',
    commandCharges: new RunnerCommandAccounting(),
  });
  mockUsbmuxPostCommand.mockImplementation(async () => {
    (session.launch.local!.child as { exitCode: number | null }).exitCode = 65;
    throw new Error('ECONNREFUSED');
  });

  await assert.rejects(
    () =>
      waitForRunner(
        xctestIosDevice,
        RUNNER_ENDPOINT_FIXTURE,
        { command: 'uptime' },
        '/tmp/runner.log',
        100,
        session,
      ),
    (error: unknown) => {
      const appError = error as AppError;
      assert.equal(appError.message, 'Runner did not accept connection (xcodebuild exited early)');
      assert.equal(appError.details?.runnerConnectFailureReason, 'xcodebuild_exited_early');
      assert.equal(
        (appError.details?.xcodebuild as { exitCode?: number } | undefined)?.exitCode,
        65,
      );
      assert.match(
        String((appError.details?.xcodebuild as { stderr?: string } | undefined)?.stderr),
        /Developer App Certificate is not trusted/,
      );
      return true;
    },
  );

  assert.equal(mockUsbmuxPostCommand.mock.calls.length, 1);
});

test('waitForRunner carries the disk-image state when the runner is still alive at the connect deadline (#2683)', async () => {
  // The alive-child twin of the early exit: `xcodebuild` never exits, the runner never answers, and
  // the failure a locked phone produces this way must still say what the phone reported.
  const session: RunnerSession = makeRunnerSession({
    sessionId: 'starting-device-session',
    device: xctestIosDevice,
    deviceId: xctestIosDevice.id,
    endpoint: { port: 8100, token: 'runner-token-fixture' },
    xctestrunPath: '/tmp/runner.xctestrun',
    jsonPath: '/tmp/runner.json',
    testPromise: new Promise(() => {}),
    child: { pid: 1234, exitCode: null } as ExecBackgroundResult['child'],
    state: 'starting',
    commandCharges: new RunnerCommandAccounting(),
    startupDeviceStates: {
      developerMode: 'enabled',
      developerDiskImage: 'unavailable',
      developerDiskImageHint: 'Unlock the iPhone so it can mount the developer disk image.',
    },
  });
  mockUsbmuxPostCommand.mockRejectedValue(new Error('ECONNREFUSED'));
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

  await assert.rejects(
    () =>
      waitForRunner(
        xctestIosDevice,
        RUNNER_ENDPOINT_FIXTURE,
        { command: 'uptime' },
        '/tmp/runner.log',
        100,
        session,
      ),
    (error: unknown) => {
      const appError = error as AppError;
      assert.equal(appError.message, 'Runner did not accept connection');
      assert.equal(appError.details?.runnerConnectFailureReason, 'runner_connect_refused');
      assert.equal(appError.details?.developerDiskImage, 'unavailable');
      assert.equal(appError.details?.reason, 'IOS_RUNNER_CONNECT_TIMEOUT');
      assert.doesNotMatch(String(appError.details?.hint), /Unlock the iPhone/);
      return true;
    },
  );
});

test('waitForRunner reports the usbmux verdict for xctest devices without retrying', async () => {
  // Regression: an XCTest device has no tunnel, so retrying cannot attach a
  // cable. Before this was terminal, readiness preflight and read-only
  // commands burned the whole connect budget and lost the recovery hint.
  mockUsbmuxPostCommand.mockRejectedValue(usbmuxDeviceUnattachedError());
  stubSuccessfulFetch();

  await assert.rejects(
    () =>
      waitForRunner(
        xctestIosDevice,
        RUNNER_ENDPOINT_FIXTURE,
        { command: 'snapshot' },
        undefined,
        5_000,
      ),
    (error: unknown) => {
      const appError = error as AppError;
      assert.equal(appError.code, 'DEVICE_NOT_FOUND');
      assert.match(String(appError.details?.hint), /Connect the device by cable/);
      assert.equal(appError.message.includes('Runner did not accept connection'), false);
      return true;
    },
  );

  assert.equal(mockUsbmuxPostCommand.mock.calls.length, 1);
  assert.equal(vi.mocked(fetch).mock.calls.length, 0);
  assert.equal(mockRunCmd.mock.calls.length, 0);
});

test('waitForRunner routes coredevice physical devices through usbmux first', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);

  const response = await waitForRunner(
    iosDevice,
    RUNNER_ENDPOINT_FIXTURE,
    { command: 'snapshot' },
    undefined,
    5_000,
  );

  assert.equal(response.status, 200);
  assert.equal(fetchMock.mock.calls.length, 0);
  assert.equal(mockRunCmd.mock.calls.length, 0);
  assert.equal(mockUsbmuxPostCommand.mock.calls.length, 1);
});

test('waitForRunner falls back to the tunnel route inside the same attempt', async () => {
  mockUsbmuxPostCommand.mockRejectedValue(usbmuxDeviceUnattachedError());
  stubSuccessfulFetch();
  mockRunCmd.mockResolvedValue({ tunnelIp: 'fd00::123' });

  const response = await waitForRunner(
    iosDevice,
    RUNNER_ENDPOINT_FIXTURE,
    { command: 'snapshot' },
    undefined,
    5_000,
  );

  assert.equal(response.status, 200);
  // One usbmux probe, then the tunnel endpoint — no retry round trip in between.
  assert.equal(mockUsbmuxPostCommand.mock.calls.length, 1);
  assert.equal(vi.mocked(fetch).mock.calls[0]?.[0], 'http://[fd00::123]:8100/command');
});

function makeReadyRunnerSession(): RunnerSession {
  return makeRunnerSession({
    sessionId: 'ready-session',
    device: iosSimulator,
    deviceId: iosSimulator.id,
    endpoint: { port: 8100, token: 'runner-token-fixture' },
    xctestrunPath: '/tmp/runner.xctestrun',
    jsonPath: '/tmp/runner.json',
    testPromise: Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
    child: { pid: 1234, exitCode: null } as ExecBackgroundResult['child'],
    state: 'ready',
    commandCharges: new RunnerCommandAccounting(),
  });
}

test('resolveRunnerEarlyExitHint surfaces busy-connecting guidance', () => {
  const hint = resolveRunnerEarlyExitHint(
    'Runner did not accept connection (xcodebuild exited early)',
    'Ineligible destinations for the "AgentDeviceRunner" scheme:\n{ error:Device is busy (Connecting to iPhone) }',
    '',
  );
  assert.match(hint, /still connecting/i);
});

test('resolveRunnerEarlyExitHint falls back to runner connect timeout hint', () => {
  const hint = resolveRunnerEarlyExitHint(
    'Runner did not accept connection (xcodebuild exited early)',
    '',
    'xcodebuild failed unexpectedly',
  );
  assert.match(hint, /retry runner startup/i);
  assert.match(hint, /pnpm clean:xcuitest/i);
});

const UI_AUTOMATION_STALL_LOG =
  'Testing started\n2026-12-22 10:00:00.000 xcodebuild[1234:5678] [Default] Running tests...\n';
const ECONNREFUSED_ERROR = () =>
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8100'), { code: 'ECONNREFUSED' });

function makeStartingSessionWithLog(device: typeof iosDevice | typeof iosSimulator, log: string) {
  const runnerLogPath = path.join(mkdtempForTestSync('runner-ui-automation-'), 'runner.log');
  fs.writeFileSync(runnerLogPath, log);
  return makeRunnerSession({
    sessionId: 'starting-log-session',
    device,
    deviceId: device.id,
    endpoint: RUNNER_ENDPOINT_FIXTURE,
    xctestrunPath: '/tmp/runner.xctestrun',
    jsonPath: '/tmp/runner.json',
    runnerLogPath,
    readLogTail: (maxBytes) =>
      readRunnerLogTail({ logPath: runnerLogPath, startOffset: 0 }, maxBytes),
    testPromise: new Promise(() => {}),
    child: { pid: 1234, exitCode: null } as ExecBackgroundResult['child'],
    state: 'starting',
    commandCharges: new RunnerCommandAccounting(),
  });
}

async function connectTimeoutErrorFor(
  device: typeof iosDevice | typeof iosSimulator,
  log: string,
): Promise<{ error: AppError; session: RunnerSession }> {
  const session = makeStartingSessionWithLog(device, log);
  if (device.kind === 'device') mockUsbmuxPostCommand.mockRejectedValue(ECONNREFUSED_ERROR());
  else vi.stubGlobal('fetch', vi.fn().mockRejectedValue(ECONNREFUSED_ERROR()));
  const caught = await waitForRunner(
    device,
    RUNNER_ENDPOINT_FIXTURE,
    { command: 'snapshot' },
    undefined,
    100,
    session,
  ).catch((error: unknown) => error as AppError);
  assert.ok(caught instanceof AppError);
  return { error: caught, session };
}

test('physical iOS connect timeout after Running tests... surfaces Enable UI Automation hint', async () => {
  const { error, session } = await connectTimeoutErrorFor(xctestIosDevice, UI_AUTOMATION_STALL_LOG);

  assert.equal(error.details?.reason, 'ui_automation_prompt_pending');
  assert.match(error.message, /Enable UI Automation/);
  assert.match(String(error.details?.hint), /Enter iPhone Passcode for 'XCTest'/);
  assert.match(String(error.details?.hint), /Settings > Developer > Enable UI Automation/);
  assert.equal(error.details?.logPath, session.runnerLogPath);
  assert.equal(error.details?.dispatched, 'no');
  assert.equal(shouldRetryRunnerConnectError(error), true);
  assert.equal(isRetryableRunnerError(error), false);
  assert.equal(shouldRestartRunnerBeforeCommandSend(error, { command: 'snapshot' }), false);
  assert.equal(shouldRebuildCachedRunnerArtifact(error), false);
});

test('physical iOS launch after Running tests... still retries and succeeds when runner answers', async () => {
  const session = makeStartingSessionWithLog(xctestIosDevice, UI_AUTOMATION_STALL_LOG);
  mockUsbmuxPostCommand
    .mockRejectedValueOnce(ECONNREFUSED_ERROR())
    .mockResolvedValueOnce(runnerTransportResponse());

  const response = await waitForRunner(
    xctestIosDevice,
    RUNNER_ENDPOINT_FIXTURE,
    { command: 'snapshot' },
    undefined,
    2_000,
    session,
  );

  assert.equal(response.status, 200);
  assert.equal(mockUsbmuxPostCommand.mock.calls.length, 2);
});

test.each([
  ['simulator device', iosSimulator, UI_AUTOMATION_STALL_LOG],
  [
    'physical device after headless startup',
    xctestIosDevice,
    `${UI_AUTOMATION_STALL_LOG}AGENT_DEVICE_RUNNER_HEADLESS_STARTUP=1\n`,
  ],
  [
    'physical device after listener ready',
    xctestIosDevice,
    `${UI_AUTOMATION_STALL_LOG}AGENT_DEVICE_RUNNER_LISTENER_READY\n`,
  ],
  [
    'physical device after TEST EXECUTE FAILED',
    xctestIosDevice,
    `${UI_AUTOMATION_STALL_LOG}** TEST EXECUTE FAILED **\n`,
  ],
] as const)(
  'connect timeout for %s does not emit UI Automation prompt hint',
  async (_, device, log) => {
    const { error } = await connectTimeoutErrorFor(device, log);
    assert.equal(error.details?.reason, 'IOS_RUNNER_CONNECT_TIMEOUT');
    assert.doesNotMatch(String(error.details?.hint), /Enable UI Automation/);
  },
);

test('physical iOS signing error preserves signing reason and hint even with Running tests...', () => {
  const classified = classifyRunnerStartupFailure(
    new AppError('COMMAND_FAILED', 'xcodebuild failed', {
      stderr: `${UI_AUTOMATION_STALL_LOG}error: Signing for "AgentDeviceRunner" requires a development team\n`,
      ...runnerLaunchLogClassificationDetails(xctestIosDevice),
    }),
  );

  assert.equal(classified.reason, 'signing_no_development_team');
  assert.match(classified.hint, /AGENT_DEVICE_IOS_TEAM_ID/);
  assert.doesNotMatch(classified.hint, /Enable UI Automation/);
});
