import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { DaemonConnection } from '@agent-device/contracts/client';
import type { DaemonStopResult } from '@agent-device/daemon-contracts/daemon-stop';
import { readProcessStartTime } from '@agent-device/host-kit/process';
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

const UNCONFIRMED = {
  code: 'COMMAND_FAILED',
  details: { reason: 'request_canceled', outcome: 'unconfirmed' },
};

// Two real start-time tokens from one source: only those can prove two lifetimes differ.
const START = readProcessStartTime(process.pid)!;
const SUCCESSOR_START = readProcessStartTime(1)!;

afterEach(() => {
  vi.clearAllMocks();
});

type Recorded = { pid: number; processStartTime?: string };

function connectionWithRecord(recorded: Recorded | null): {
  connection: DaemonConnection;
  host: ReturnType<typeof createTestHostEnvironment>;
  writeRecord: (next: Recorded) => void;
} {
  const stateDir = mkdtempForTestSync('agent-device-sdk-stop-');
  const writeRecord = (next: Recorded) =>
    fs.writeFileSync(`${stateDir}/daemon.json`, JSON.stringify(next), { mode: 0o600 });
  if (recorded) writeRecord(recorded);
  return {
    connection: { stateDir, daemon: { pid: 123, processStartTime: START }, started: true },
    host: createTestHostEnvironment({ cwd: path.dirname(stateDir) }),
    writeRecord,
  };
}

test('the two start-time tokens differ', () => {
  assert.notEqual(START, SUCCESSOR_START);
});

test('stops the daemon the connection names, merges its report and cleans its runners', async () => {
  const { connection, host } = connectionWithRecord({ pid: 123, processStartTime: START });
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
    startTime: START,
    ownership: 'detached',
  });
  assert.deepEqual(mocks.cleanupDaemonOwner.mock.calls, [[{ pid: 123, startTime: START }]]);
});

test.for([
  ['a successor with the same pid', { pid: 123, processStartTime: SUCCESSOR_START }],
  ['a successor with another pid', { pid: 456, processStartTime: START }],
] as const)('leaves %s alone', async ([, recorded]) => {
  const { connection, host } = connectionWithRecord(recorded);

  const report = await stopDaemon(connection, { clean: true, host });

  assert.equal(mocks.stopDaemon.mock.calls.length, 0, 'nothing was signaled');
  assert.equal(mocks.cleanupDaemonOwner.mock.calls.length, 0, 'nothing was cleaned');
  assert.equal(report.mode, 'not-running');
  assert.equal(report.cleanupConfidence, 'unknown');
  assert.equal(report.clean, false);
  assert.match(report.warnings.join('\n'), new RegExp(`pid ${recorded.pid}\\) was left alone`));
});

test('an empty state directory reports not-running and stops nothing', async () => {
  const { connection, host } = connectionWithRecord(null);

  const report = await stopDaemon(connection, { clean: true, host });

  assert.equal(report.mode, 'not-running');
  assert.equal(mocks.stopDaemon.mock.calls.length, 0);
  assert.equal(mocks.cleanupDaemonOwner.mock.calls.length, 0);
  assert.match(report.warnings.join('\n'), /No daemon is registered there now/);
});

test.for([
  ['the record lost its start time', { pid: 123 }, { pid: 123, processStartTime: START }],
  ['the connection has no start time', { pid: 123, processStartTime: START }, { pid: 123 }],
  [
    'the connection start time is blank',
    { pid: 123, processStartTime: START },
    { pid: 123, processStartTime: ' ' },
  ],
] as const)(
  'a same-pid match is unproven when %s, and nothing is signaled',
  async ([, recorded, daemon]) => {
    const { connection, host } = connectionWithRecord(recorded);

    await expect(
      stopDaemon({ ...connection, daemon }, { clean: true, host }),
    ).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: { reason: 'daemon-identity-unproven' },
    });
    assert.equal(mocks.stopDaemon.mock.calls.length, 0);
  },
);

test('a successor holding the lock after the stopped daemon exited is reported, not raised', async () => {
  const { connection, host, writeRecord } = connectionWithRecord({
    pid: 123,
    processStartTime: START,
  });
  const { AppError } = await vi.importActual<typeof import('@agent-device/kernel/errors')>(
    '@agent-device/kernel/errors',
  );
  const contended = new AppError('COMMAND_FAILED', 'Daemon retirement could not be confirmed.', {
    reason: 'daemon_retirement_unconfirmed',
    retirement: {
      status: 'retained',
      reason: 'lock-busy',
      removedInfo: false,
      termination: { status: 'exited', mode: 'graceful', identity: { pid: 123, startTime: START } },
    },
  });
  mocks.stopDaemon.mockImplementation(async () => {
    writeRecord({ pid: 456, processStartTime: SUCCESSOR_START });
    throw contended;
  });

  const report = await stopDaemon(connection, { host });

  assert.equal(report.mode, 'not-running');
  assert.equal(report.providerReleases.status, 'unknown');
  assert.match(report.warnings.join('\n'), /pid 456\) was left alone/);

  writeRecord({ pid: 123, processStartTime: START });
  mocks.stopDaemon.mockImplementation(async () => {
    throw contended;
  });
  await expect(stopDaemon(connection, { host })).rejects.toBe(contended);
});

test('an abort while the stop runs rejects as unconfirmed, even if another listener stops propagation', async () => {
  const { connection, host } = connectionWithRecord({ pid: 123, processStartTime: START });
  let finish: (result: DaemonStopResult) => void = () => {};
  mocks.stopDaemon.mockReturnValue(new Promise<DaemonStopResult>((done) => (finish = done)));
  const controller = new AbortController();
  controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());

  const stopping = stopDaemon(connection, { host, signal: controller.signal });
  await vi.waitFor(() => assert.equal(mocks.stopDaemon.mock.calls.length, 1));
  controller.abort();

  await expect(stopping).rejects.toMatchObject(UNCONFIRMED);
  finish(GRACEFUL);
});

test('an already aborted signal stops nothing', async () => {
  const { connection, host } = connectionWithRecord({ pid: 123, processStartTime: START });

  await expect(stopDaemon(connection, { host, signal: AbortSignal.abort() })).rejects.toMatchObject(
    UNCONFIRMED,
  );
  assert.equal(mocks.stopDaemon.mock.calls.length, 0);
});
