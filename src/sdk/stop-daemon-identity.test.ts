import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import type { DaemonConnection } from '@agent-device/contracts/client';
import type { DaemonStopResult } from '@agent-device/daemon-contracts/daemon-stop';
import { readProcessStartTime } from '@agent-device/host-kit/process';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { stopDaemon } from './stop-daemon.ts';

const PROBE_PID = 4_242_424;
const HOST_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;

const REPORT: DaemonStopResult = {
  stopped: true,
  mode: 'graceful',
  cleanupConfidence: 'known',
  claimsReleased: [],
  claimsOrphaned: [],
  claimsSuperseded: [],
  claimsUnattributable: [],
  providerReleases: { status: 'completed', released: [], pending: [] },
  warnings: [],
};

const mocks = vi.hoisted(() => ({
  resolveReader: vi.fn<
    typeof import('@agent-device/plugins/plugin-sync').resolveDarwinIdentityReader
  >(async () => undefined),
  stopLocalDaemon: vi.fn(),
  recorded: [] as Array<string | null>,
}));

// The resolver reads the store; the stop's own dispatch is replaced so the test observes the
// identity scope the stop ran in without starting a daemon.
vi.mock('@agent-device/plugins/plugin-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/plugins/plugin-sync')>()),
  resolveDarwinIdentityReader: mocks.resolveReader,
}));
vi.mock('../client/daemon-stop.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../client/daemon-stop.ts')>()),
  stopLocalDaemon: mocks.stopLocalDaemon,
}));

// Wired after the imports so the recorded read resolves through the scope the stop binds.
mocks.stopLocalDaemon.mockImplementation(async () => {
  mocks.recorded.push(readProcessStartTime(PROBE_PID));
  return REPORT;
});

afterEach(() => {
  mocks.resolveReader.mockClear();
  mocks.stopLocalDaemon.mockClear();
  mocks.recorded.length = 0;
  Object.defineProperty(process, 'platform', HOST_PLATFORM);
});

function connection(): DaemonConnection {
  return {
    stateDir: mkdtempForTestSync('agent-device-sdk-stop-identity-'),
    daemon: { pid: 123, processStartTime: 'macos:1797717675:293870' },
    started: true,
  };
}

function hostFor(name: string) {
  return createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: name } });
}

function stubObserver(birth: string) {
  return {
    observe: () => ({
      status: 'found',
      errno: '',
      state: 'S',
      birth,
      command: null,
      commandOutcome: '',
      commandErrno: '',
    }),
    list: () => [],
  };
}

// The stop's identity reads answer from the reader its own host selected, bound into the scope the
// stop runs in — proved by a process-start read inside the stop resolving to the stub's token.
test('the stop runs inside its host selected reader scope', async () => {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'darwin' });
  mocks.resolveReader.mockImplementation(async () => stubObserver('1797717675:293870'));

  const report = await stopDaemon(connection(), { host: hostFor('/home-a') });

  assert.equal(report.stopped, true);
  assert.deepEqual(mocks.recorded, ['macos:1797717675:293870']);
});

// Each host's stop binds its own reader: one host's token never answers the other's stop.
test('stops keep their own host reader', async () => {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'darwin' });
  mocks.resolveReader.mockImplementation(async (env: NodeJS.ProcessEnv) =>
    env.AGENT_DEVICE_HOME === '/home-a'
      ? stubObserver('1797717675:293870')
      : stubObserver('1797717676:293871'),
  );

  await stopDaemon(connection(), { host: hostFor('/home-a') });
  await stopDaemon(connection(), { host: hostFor('/home-b') });

  assert.deepEqual(mocks.recorded, ['macos:1797717675:293870', 'macos:1797717676:293871']);
});

// An abort before the stop begins answers the unconfirmed error without resolving the reader: the
// plugin is never loaded and no stop is dispatched.
test('a pre-aborted stop resolves no reader and dispatches no stop', async () => {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'darwin' });
  mocks.resolveReader.mockImplementation(async () => stubObserver('1797717675:293870'));
  const controller = new AbortController();
  controller.abort();

  const rejection = (await stopDaemon(connection(), {
    host: hostFor('/home-a'),
    signal: controller.signal,
  }).catch((error: unknown) => error)) as {
    details?: { reason?: string; outcome?: string };
  };

  assert.equal(rejection?.details?.reason, 'request_canceled');
  assert.equal(rejection?.details?.outcome, 'unconfirmed');
  assert.equal(mocks.resolveReader.mock.calls.length, 0, 'the plugin reader was never resolved');
  assert.equal(mocks.stopLocalDaemon.mock.calls.length, 0, 'the stop was never dispatched');
});

// A cancellation while the reader resolves rejects with the documented unconfirmed error. Even when
// the stalled reader answers only after the abort, the stop must not dispatch late.
test('a cancel during reader resolution is unconfirmed and dispatches no stop', async () => {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'darwin' });
  let releaseReader!: () => void;
  const stalled = new Promise<void>((resolve) => (releaseReader = resolve));
  mocks.resolveReader.mockImplementation(async () => {
    await stalled;
    return stubObserver('1797717675:293870');
  });
  const controller = new AbortController();
  const pending = stopDaemon(connection(), {
    host: hostFor('/home-a'),
    signal: controller.signal,
  });
  const rejection = pending.catch((error: unknown) => error);
  // Let the resolution reach the stalled reader before cancelling.
  await vi.waitFor(() => assert.ok(mocks.resolveReader.mock.calls.length >= 1));
  controller.abort();

  const error = (await rejection) as { details?: { reason?: string; outcome?: string } };
  assert.equal(error?.details?.reason, 'request_canceled');
  assert.equal(error?.details?.outcome, 'unconfirmed');
  // The reader answers only after the abort; let that resolution run, then confirm no late stop.
  releaseReader();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mocks.stopLocalDaemon.mock.calls.length, 0, 'the stop was never dispatched');
  assert.deepEqual(mocks.recorded, [], 'the stop body never ran');
});
