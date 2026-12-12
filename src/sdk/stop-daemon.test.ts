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
}));

vi.mock('@agent-device/daemon-contracts/daemon-stop', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/daemon-contracts/daemon-stop')>()),
  stopDaemon: mocks.stopDaemon,
}));
vi.mock('@agent-device/daemon-contracts/daemon-shutdown-report', () => ({
  readDaemonShutdownReport: () => ({
    providerReleases: { released: [{ leaseId: 'grant-1' }], pending: [] },
    claims: { released: [], orphaned: [], superseded: [], unattributable: [] },
  }),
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

function connectionWithRecord(recorded: { pid: number; processStartTime: string }): {
  connection: DaemonConnection;
  host: ReturnType<typeof createTestHostEnvironment>;
} {
  const stateDir = mkdtempForTestSync('agent-device-sdk-stop-');
  fs.writeFileSync(`${stateDir}/daemon.json`, JSON.stringify(recorded), { mode: 0o600 });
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

test('an abort while the stop runs rejects as unconfirmed, never as released', async () => {
  const { connection, host } = connectionWithRecord({ pid: 123, processStartTime: 'start-1' });
  let finish: (result: DaemonStopResult) => void = () => {};
  mocks.stopDaemon.mockReturnValue(new Promise<DaemonStopResult>((done) => (finish = done)));
  const controller = new AbortController();

  const stopping = stopDaemon(connection, { host, signal: controller.signal });
  await vi.waitFor(() => assert.equal(mocks.stopDaemon.mock.calls.length, 1));
  controller.abort();

  const error = await stopping.then(
    () => assert.fail('an aborted stop must not resolve'),
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof AppError);
  assert.equal(error.details?.reason, 'request_canceled');
  assert.equal(error.details?.outcome, 'unconfirmed');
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
