import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readProcessStartTime } from '@agent-device/host-kit/process';
import * as hostProcess from '@agent-device/host-kit/process';
import { AppError } from '@agent-device/kernel/errors';
import { afterEach, expect, test, vi } from 'vitest';
import { mkdtempForTestSync, createTestHostEnvironment } from '@agent-device/test-kit';
import {
  resolveDaemonPaths,
  type DaemonPaths,
} from '@agent-device/daemon-contracts/daemon-resolution';
import { readDaemonStopIdentity } from '@agent-device/daemon-contracts/daemon-registration';
import { stopRecordedDaemon } from '../daemon-client-stop.ts';
import * as transport from '../daemon-client-transport.ts';

afterEach(() => vi.restoreAllMocks());

test.each([
  ['embedded', false],
  ['embedded', true],
  ['future-owner', false],
  ['future-owner', true],
] as const)(
  'stop refuses live %s ownership without transport (start time recorded: %s)',
  async (ownership, withStartTime) => {
    const paths = resolveDaemonPaths(mkdtempForTestSync('agent-device-stop-owner-'));
    const processStartTime = withStartTime ? readProcessStartTime(process.pid) : undefined;
    if (withStartTime) expect(processStartTime).toBeTruthy();
    const record = JSON.stringify({ pid: process.pid, ownership, processStartTime });
    fs.writeFileSync(paths.infoPath, record);
    const send = vi.spyOn(transport, 'sendRequest');
    const signals = vi.spyOn(process, 'kill');
    await expect(
      stopRecordedDaemon(readDaemonStopIdentity(paths.infoPath), {
        paths,
        host: createTestHostEnvironment(),
      }),
    ).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: {
        reason: ownership === 'embedded' ? 'daemon-owner-embedded' : 'daemon-owner-unrecognized',
        pid: process.pid,
      },
    });
    expect(send).not.toHaveBeenCalled();
    expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
    expect(fs.readFileSync(paths.infoPath, 'utf8')).toBe(record);
  },
);

// #2376: a stop whose own verification read was refused says so, and keeps the retirement
// verdict and its evidence. A stop whose read answered — with a mismatching command, or no
// evidence — keeps the ordinary unconfirmed-retirement error. The disclosure rides on the
// failure the stop's own read captured; nothing probes the host again.

/** A live synthetic daemon recorded with its real start time; the record and child end with the test. */
async function withRecordedLiveDaemon(
  stop: (paths: DaemonPaths, pid: number, startTime: string) => Promise<void>,
): Promise<void> {
  const paths = resolveDaemonPaths(mkdtempForTestSync('agent-device-stop-identity-'));
  const host = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  try {
    const processStartTime = readProcessStartTime(host.pid!);
    expect(processStartTime).toBeTruthy();
    fs.writeFileSync(
      paths.infoPath,
      JSON.stringify({ pid: host.pid, processStartTime, ownership: 'detached' }),
    );
    await stop(paths, host.pid!, processStartTime!);
  } finally {
    host.stdin?.end();
    await once(host, 'exit');
  }
}

test.each([
  [
    'denied',
    { reason: 'process-identity-read-denied', tool: '/bin/ps', errno: 'EPERM' },
    /process-identity-read-denied \(EPERM from \/bin\/ps\)/,
    /Check that \/bin\/ps can execute for this process, then retry\./,
  ],
  [
    'missing tool',
    { reason: 'process-identity-tool-missing', tool: '/bin/ps', errno: 'ENOENT' },
    /process-identity-tool-missing \(ENOENT from \/bin\/ps\)/,
    /Install or restore the process-table tool, then retry\./,
  ],
] as const)(
  'stop discloses a %s identity read, pinned, without changing the verdict',
  async (_label, unavailable, refusal, action) => {
    await withRecordedLiveDaemon(async (paths, pid, processStartTime) => {
      const command = vi
        .spyOn(hostProcess, 'readProcessCommandEvidence')
        .mockReturnValue({ command: null, unavailable });
      const send = vi.spyOn(transport, 'sendRequest');
      const signals = vi.spyOn(process, 'kill');
      const thrown = await stopRecordedDaemon(readDaemonStopIdentity(paths.infoPath), {
        paths,
        host: createTestHostEnvironment(),
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(thrown).toBeInstanceOf(AppError);
      const error = thrown as AppError;
      // The message names the read that never ran; the hint stays the short action.
      expect(error.message).toMatch(refusal);
      const details = error.details;
      expect(details).toMatchObject({
        reason: 'daemon-identity-read-refused',
        pid,
        terminationReason: 'identity-unverified',
        identityUnavailable: unavailable,
        retirement: { status: 'retained', reason: 'exit-unconfirmed' },
      });
      const hint = String(details?.hint);
      expect(hint).toMatch(action);
      // The hint names the action only; it infers no cause and prescribes no bypass.
      expect(hint).not.toMatch(
        /sandbox|escalat|outside the|bypass|privile|own means|did not answer/i,
      );
      // The verification read ran once, on the daemon's pid, and nothing launched the tool again.
      expect(command).toHaveBeenCalledWith(pid, processStartTime);
      expect(send).not.toHaveBeenCalled();
      expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
    });
  },
);

test('stop keeps the unconfirmed retirement when its verification read answered', async () => {
  await withRecordedLiveDaemon(async (paths) => {
    // A readable command that is not this daemon's: verification fails, and no read was refused.
    vi.spyOn(hostProcess, 'readProcessCommandEvidence').mockReturnValue({
      command: 'node /tmp/not-a-daemon.js',
    });
    const send = vi.spyOn(transport, 'sendRequest');
    const signals = vi.spyOn(process, 'kill');
    await expect(
      stopRecordedDaemon(readDaemonStopIdentity(paths.infoPath), {
        paths,
        host: createTestHostEnvironment(),
      }),
    ).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: {
        reason: 'daemon_exit_unconfirmed',
        terminationReason: 'identity-unverified',
      },
    });
    expect(send).not.toHaveBeenCalled();
    expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
  });
});

test('stop with no recorded lifetime keeps the unconfirmed retirement without a diagnosis', async () => {
  const paths = resolveDaemonPaths(mkdtempForTestSync('agent-device-stop-no-lifetime-'));
  // The record names no start time, so the stop never reads identity at all: there is no captured
  // refusal to disclose, and the ordinary error stays.
  const record = JSON.stringify({ pid: process.pid, ownership: 'detached' });
  fs.writeFileSync(paths.infoPath, record);
  const command = vi.spyOn(hostProcess, 'readProcessCommandEvidence');
  const send = vi.spyOn(transport, 'sendRequest');
  const signals = vi.spyOn(process, 'kill');
  await expect(
    stopRecordedDaemon(readDaemonStopIdentity(paths.infoPath), {
      paths,
      host: createTestHostEnvironment(),
    }),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: {
      reason: 'daemon_exit_unconfirmed',
      terminationReason: 'missing-start-time',
    },
  });
  expect(command).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
  expect(fs.readFileSync(paths.infoPath, 'utf8')).toBe(record);
});

test('stop refuses an unreadable record without a request or signal', async () => {
  const paths = resolveDaemonPaths(mkdtempForTestSync('agent-device-stop-unreadable-'));
  fs.writeFileSync(paths.infoPath, '{not json');
  const send = vi.spyOn(transport, 'sendRequest');
  const signals = vi.spyOn(process, 'kill');
  await expect(
    stopRecordedDaemon(readDaemonStopIdentity(paths.infoPath), {
      paths,
      host: createTestHostEnvironment(),
    }),
  ).rejects.toMatchObject({ details: { reason: 'daemon-record-unreadable' } });
  expect(send).not.toHaveBeenCalled();
  expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
  expect(fs.readFileSync(paths.infoPath, 'utf8')).toBe('{not json');
});

test.each(['embedded', 'future-owner'])(
  'stop has no process to retire for %s ownership without a PID',
  async (ownership) => {
    const paths = resolveDaemonPaths(mkdtempForTestSync('agent-device-stop-no-pid-'));
    const record = JSON.stringify({ ownership });
    fs.writeFileSync(paths.infoPath, record);
    const send = vi.spyOn(transport, 'sendRequest');
    const signals = vi.spyOn(process, 'kill');
    await expect(
      stopRecordedDaemon(readDaemonStopIdentity(paths.infoPath), {
        paths,
        host: createTestHostEnvironment(),
      }),
    ).resolves.toMatchObject({ stopped: false, mode: 'not-running' });
    expect(send).not.toHaveBeenCalled();
    expect(signals).not.toHaveBeenCalled();
    expect(fs.readFileSync(paths.infoPath, 'utf8')).toBe(record);
  },
);

test.each([
  ['embedded', true],
  ['embedded', false],
  ['future-owner', true],
  ['future-owner', false],
] as const)(
  'stop requires lifetime proof to retire an exited %s host (start time recorded: %s)',
  async (ownership, withStartTime) => {
    const paths = resolveDaemonPaths(mkdtempForTestSync('agent-device-stop-exited-host-'));
    const host = spawn(process.execPath, ['-e', "process.stdin.resume(); console.log('ready')"], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      await once(host.stdout!, 'data');
      const processStartTime = readProcessStartTime(host.pid!);
      expect(processStartTime).toBeTruthy();
      fs.writeFileSync(
        paths.infoPath,
        JSON.stringify({
          pid: host.pid,
          processStartTime: withStartTime ? processStartTime : undefined,
          ownership,
        }),
      );
      const exited = once(host, 'exit');
      host.stdin!.end();
      await exited;
      const send = vi.spyOn(transport, 'sendRequest');
      const signals = vi.spyOn(process, 'kill');
      const stopped = stopRecordedDaemon(readDaemonStopIdentity(paths.infoPath), {
        paths,
        host: createTestHostEnvironment(),
      });
      if (withStartTime) {
        await expect(stopped).resolves.toMatchObject({ stopped: false, mode: 'not-running' });
      } else {
        await expect(stopped).rejects.toMatchObject({
          details: {
            reason:
              ownership === 'embedded' ? 'daemon-owner-embedded' : 'daemon-owner-unrecognized',
          },
        });
      }
      expect(send).not.toHaveBeenCalled();
      expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
      expect(fs.existsSync(paths.infoPath)).toBe(!withStartTime);
    } finally {
      if (host.exitCode === null) host.kill();
    }
  },
);
