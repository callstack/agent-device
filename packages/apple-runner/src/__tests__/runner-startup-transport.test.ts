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
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import { shouldRetryRunnerConnectError } from '../runner-error-classification.ts';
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

/** A simulator session whose launch log grows as another program answers on the runner's port. */
function startingSessionWithLog(log: { text: string }, ready: AbortController): RunnerSession {
  return makeRunnerSession({
    device: iosSimulator,
    state: 'starting',
    startupRetryWake: ready.signal,
    readLogTail: () => log.text,
  });
}

function stubForeignServer(onAnswer: (count: number) => void) {
  const foreign = vi.fn(async () => {
    onAnswer(foreign.mock.calls.length);
    return new Response('not a runner', { status: 404 });
  });
  vi.stubGlobal('fetch', foreign);
  return foreign;
}

const LISTENER_PORT_IN_USE_LOG =
  'AGENT_DEVICE_RUNNER_LISTENER_FAILED=POSIXErrorCode(rawValue: 48): Address already in use\n';

test.each([
  { when: 'by the first answer', failsAtAnswer: 1, exits: false },
  { when: 'after the first answer', failsAtAnswer: 2, exits: false },
  { when: 'and exits during the answer', failsAtAnswer: 1, exits: true },
])(
  'waitForRunner names a port another server holds when the runner logs it $when (#6075)',
  async ({ failsAtAnswer, exits }) => {
    const log = { text: '' };
    const settled = new AbortController();
    const session = startingSessionWithLog(log, settled);
    const foreign = stubForeignServer((count) => {
      if (count !== failsAtAnswer) return;
      log.text = LISTENER_PORT_IN_USE_LOG;
      if (!exits) return;
      session.launch.local!.child!.exitCode = 65;
      settled.abort();
    });

    const error = await waitForRunner(
      iosSimulator,
      session.endpoint,
      { command: 'uptime' },
      undefined,
      5_000,
      session,
    ).catch((error: unknown) => error);

    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'runner_listener_port_in_use');
    assert.match(error.message, /runner listener port 8100 is already in use/);
    assert.equal(foreign.mock.calls.length, failsAtAnswer);
  },
);

test('waitForRunner refuses a starting runner without a token rule once its listener is ready', async () => {
  const ready = new AbortController();
  const session = startingSessionWithLog({ text: '' }, ready);
  const answers = stubForeignServer(() => ready.abort());

  const error = await waitForRunner(
    iosSimulator,
    session.endpoint,
    { command: 'uptime' },
    undefined,
    5_000,
    session,
  ).catch((error: unknown) => error);

  assert.ok(error instanceof AppError);
  assert.equal(error.details?.reason, 'runner_token_unsupported');
  assert.equal(answers.mock.calls.length, 2);
});

test('waitForRunner reaches a runner that shares its port with another server (#6075)', async () => {
  // On macOS a listener on 127.0.0.1 opens beside one on every address and gets the new loopback
  // connections, while a connection made earlier stays with the other server. One server plays both.
  const ready = new AbortController();
  const foreignConnections = new WeakSet<Socket>();
  const server = http.createServer((request, response) => {
    if (foreignConnections.has(request.socket)) {
      response.writeHead(404).end('not a runner');
      ready.abort();
      return;
    }
    response.setHeader('X-Agent-Device-Runner-Auth', 'required').end('{"ok":true}');
  });
  server.on('connection', (socket) => {
    if (!ready.signal.aborted) foreignConnections.add(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const session = {
      ...startingSessionWithLog({ text: '' }, ready),
      endpoint: { ...RUNNER_ENDPOINT_FIXTURE, port: (server.address() as AddressInfo).port },
    };

    for (let command = 0; command < 3; command += 1) {
      const response = await waitForRunner(
        iosSimulator,
        session.endpoint,
        { command: 'uptime' },
        undefined,
        5_000,
        session,
      );
      assert.equal(await response.text(), '{"ok":true}');
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('waitForRunner refuses at once when the launch cannot report its listener', async () => {
  const session = makeRunnerSession({ device: iosSimulator, state: 'starting' });
  const answers = stubForeignServer(() => {});

  const error = await waitForRunner(
    iosSimulator,
    session.endpoint,
    { command: 'uptime' },
    undefined,
    5_000,
    session,
  ).catch((error: unknown) => error);

  assert.ok(error instanceof AppError);
  assert.equal(error.details?.reason, 'runner_token_unsupported');
  assert.equal(answers.mock.calls.length, 1);
});

test('waitForRunner keeps the token refusal when the launch log never settles the port', async () => {
  const session = startingSessionWithLog({ text: '' }, new AbortController());
  stubForeignServer(() => {});

  const error = await waitForRunner(
    iosSimulator,
    session.endpoint,
    { command: 'uptime' },
    undefined,
    500,
    session,
  ).catch((error: unknown) => error);

  assert.ok(error instanceof AppError);
  assert.equal(error.details?.reason, 'runner_token_unsupported');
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
