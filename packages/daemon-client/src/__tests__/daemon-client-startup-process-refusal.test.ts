import fs from 'node:fs';
import { expect, test, vi } from 'vitest';
import { mkdtempForTestSync, createTestHostEnvironment } from '@agent-device/test-kit';
import { AppError } from '@agent-device/kernel/errors';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { readDaemonStopIdentity } from '@agent-device/daemon-contracts/daemon-registration';

const { launch } = vi.hoisted(() => ({ launch: vi.fn() }));

vi.mock('@agent-device/host-kit/process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/process')>()),
  // A sandbox that refuses every process reader.
  readHostProcessIdentityObservations: () => new Map(),
  readProcessCommand: () => null,
  readProcessStartTime: () => null,
  assertProcessTableNotRefused: () => {
    throw new AppError('COMMAND_FAILED', 'refused', { reason: 'process-table-refused' });
  },
}));

vi.mock('@agent-device/daemon-contracts/daemon-registration-owner', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@agent-device/daemon-contracts/daemon-registration-owner')
  >()),
  launchDaemonProcess: launch,
}));

import { startLocalDaemon } from '../daemon-client-startup.ts';
import { stopRecordedDaemon } from '../daemon-client-stop.ts';

const REFUSED = { details: { reason: 'process-table-refused' } };

test('a start reports the refused process table before it launches a daemon', async () => {
  const paths = resolveDaemonPaths(mkdtempForTestSync('agent-device-start-refused-'));
  const settings = { paths, host: createTestHostEnvironment() } as Parameters<
    typeof startLocalDaemon
  >[0];
  await expect(startLocalDaemon(settings)).rejects.toMatchObject(REFUSED);
  expect(launch).not.toHaveBeenCalled();
});

test('a stop reports the refused process table and signals nothing', async () => {
  const paths = resolveDaemonPaths(mkdtempForTestSync('agent-device-stop-refused-'));
  const record = JSON.stringify({
    pid: process.pid,
    ownership: 'detached',
    processStartTime: 'posix:1000',
  });
  fs.writeFileSync(paths.infoPath, record);
  const signals = vi.spyOn(process, 'kill');
  await expect(
    stopRecordedDaemon(readDaemonStopIdentity(paths.infoPath), {
      paths,
      host: createTestHostEnvironment(),
    }),
  ).rejects.toMatchObject(REFUSED);
  expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
  expect(fs.readFileSync(paths.infoPath, 'utf8')).toBe(record);
});
