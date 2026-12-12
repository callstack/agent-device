import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, test, vi } from 'vitest';
import type { DaemonConnection } from '@agent-device/contracts/client';
import type { DaemonStopResult } from '@agent-device/daemon-contracts/daemon-stop';
import { AppError } from '@agent-device/kernel/errors';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';

const mocks = vi.hoisted(() => ({
  cleanupDaemonOwner: vi.fn(async () => undefined),
  stopDaemon: vi.fn(),
  readDaemonShutdownReport: vi.fn((_stateDir: string) => ({
    providerReleases: { released: [{ leaseId: 'grant-1' }], pending: [] },
    claims: { released: [], orphaned: [], superseded: [], unattributable: [] },
  })),
}));

vi.mock('@agent-device/daemon-contracts/daemon-stop', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/daemon-contracts/daemon-stop')>()),
  stopDaemon: mocks.stopDaemon,
}));
vi.mock('@agent-device/daemon-contracts/daemon-shutdown-report', () => ({
  readDaemonShutdownReport: mocks.readDaemonShutdownReport,
}));
vi.mock('../platform-runtime-daemon-owner-cleanup.ts', () => ({
  createDaemonOwnerCleanup: () => ({ cleanup: mocks.cleanupDaemonOwner }),
}));

import { stopDaemon } from './stop-daemon.ts';

const GRACEFUL: DaemonStopResult = {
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

afterEach(() => {
  vi.clearAllMocks();
});

function connectionWithRecord(recorded: { pid: number; processStartTime: string } | null): {
  connection: DaemonConnection;
  host: ReturnType<typeof createTestHostEnvironment>;
} {
  const stateDir = mkdtempForTestSync('agent-device-sdk-stop-');
  if (recorded) {
    fs.writeFileSync(`${stateDir}/daemon.json`, JSON.stringify(recorded), { mode: 0o600 });
  }
  return {
    connection: {
      stateDir,
      daemon: { pid: 123, processStartTime: 'start-1' },
      started: true,
    },
    host: createTestHostEnvironment({ cwd: stateDir }),
  };
}

test('stops the daemon the connection names, merges its report and cleans its runners', async () => {
  const { connection, host } = connectionWithRecord({ pid: 123, processStartTime: 'start-1' });
  mocks.stopDaemon.mockResolvedValue(GRACEFUL);

  const report = await stopDaemon(connection, { clean: true, host });

  assert.equal(report.stopped, true);
  assert.deepEqual(report.providerReleases.released, [{ leaseId: 'grant-1' }]);
  assert.equal(report.clean, true);
  assert.equal(
    fs.realpathSync(String(mocks.readDaemonShutdownReport.mock.calls[0]?.[0])),
    fs.realpathSync(connection.stateDir),
  );
  assert.deepEqual(mocks.stopDaemon.mock.calls[0]?.[0].observed, {
    pid: 123,
    startTime: 'start-1',
    ownership: 'detached',
  });
  assert.deepEqual(mocks.cleanupDaemonOwner.mock.calls, [[{ pid: 123, startTime: 'start-1' }]]);
});

test.for([
  ['a successor with the same pid', { pid: 123, processStartTime: 'start-2' }],
  ['a successor with another pid', { pid: 456, processStartTime: 'start-1' }],
] as const)('leaves %s alone', async ([, recorded]) => {
  const { connection, host } = connectionWithRecord(recorded);

  const report = await stopDaemon(connection, { clean: true, host });

  assert.equal(mocks.stopDaemon.mock.calls.length, 0, 'nothing was signaled');
  assert.equal(mocks.cleanupDaemonOwner.mock.calls.length, 0, 'nothing was cleaned');
  assert.equal(report.stopped, false);
  assert.equal(report.mode, 'not-running');
  assert.equal(report.clean, false);
  assert.match(report.warnings.join('\n'), new RegExp(`pid ${recorded.pid}\\) was left alone`));
});

test('an empty state directory reports not-running and stops nothing', async () => {
  const { connection, host } = connectionWithRecord(null);

  const report = await stopDaemon(connection, { clean: true, host });

  assert.equal(report.stopped, false);
  assert.equal(report.mode, 'not-running');
  assert.equal(mocks.stopDaemon.mock.calls.length, 0);
  assert.equal(mocks.cleanupDaemonOwner.mock.calls.length, 0);
  assert.match(report.warnings.join('\n'), /No daemon is registered there now/);
});

test('a connection without a process start time is refused before anything is read or signaled', async () => {
  const { connection, host } = connectionWithRecord({ pid: 123, processStartTime: 'start-1' });

  await assert.rejects(
    stopDaemon({ ...connection, daemon: { pid: 123 } }, { host }),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'daemon-connection-lifetime-unknown',
  );
  assert.equal(mocks.stopDaemon.mock.calls.length, 0);
});

test('an abort while the stop runs rejects as unconfirmed, never as released', async () => {
  const { connection, host } = connectionWithRecord({ pid: 123, processStartTime: 'start-1' });
  let finish: (result: DaemonStopResult) => void = () => {};
  mocks.stopDaemon.mockReturnValue(new Promise<DaemonStopResult>((done) => (finish = done)));
  const controller = new AbortController();

  const stopping = stopDaemon(connection, { host, signal: controller.signal });
  await vi.waitFor(() => assert.equal(mocks.stopDaemon.mock.calls.length, 1));
  controller.abort();

  await assert.rejects(
    stopping,
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'request_canceled' &&
      error.details.outcome === 'unconfirmed',
  );
  finish(GRACEFUL);
});

test('an already aborted signal stops nothing', async () => {
  const { connection, host } = connectionWithRecord({ pid: 123, processStartTime: 'start-1' });

  await assert.rejects(
    stopDaemon(connection, { host, signal: AbortSignal.abort() }),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'request_canceled' &&
      error.details.outcome === 'unconfirmed',
  );
  assert.equal(mocks.stopDaemon.mock.calls.length, 0);
});
