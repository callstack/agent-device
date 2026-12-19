import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readProcessStartTime } from '@agent-device/host-kit/process';
import * as hostProcess from '@agent-device/host-kit/process';
import { sleep } from '@agent-device/host-kit/retry';
import { afterEach, expect, test, vi } from 'vitest';
import { mkdtempForTestSync, createTestHostEnvironment } from '@agent-device/test-kit';
import {
  resolveDaemonPaths,
  type DaemonPaths,
} from '@agent-device/daemon-contracts/daemon-resolution';
import { readDaemonStopIdentity } from '@agent-device/daemon-contracts/daemon-registration';
import { stopRecordedDaemon } from '../daemon-client-stop.ts';
import * as transport from '../daemon-client-transport.ts';

// The exit wait's polling sleep, answered by the test's own clock.
vi.mock('@agent-device/host-kit/retry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/retry')>()),
  sleep: vi.fn(),
}));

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

// #2376: a refused stop verification says so and keeps the retirement verdict; an answered read
// keeps the ordinary error. The read is pinned at the production seam; no error class is imported.

function errnoError(code: string): Error {
  return Object.assign(new Error(`spawn refused with ${code}`), { code });
}

async function rejectionOf(run: Promise<unknown>): Promise<{
  message: string;
  details?: Record<string, unknown>;
}> {
  const thrown = await run.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(thrown).toBeInstanceOf(Error);
  return thrown as { message: string; details?: Record<string, unknown> };
}

type SeamAnswer = { command: string | null; refusal?: string };

// Each platform's own identity seams answer one scripted sequence of verification answers.
function pinIdentitySeams(processStartTime: string, answers: readonly SeamAnswer[]) {
  let calls = 0;
  const next = (): SeamAnswer => answers[Math.min(calls++, answers.length - 1)]!;
  const command = vi
    .spyOn(hostProcess, 'readProcessCommand')
    .mockImplementation((_pid, _expected, onUnavailable) => {
      const { command, refusal } = next();
      if (command !== null) return command;
      if (refusal !== undefined) onUnavailable?.({ error: errnoError(refusal), tool: '/bin/ps' });
      return null;
    });
  const identity = vi.spyOn(hostProcess, 'readDarwinIdentity').mockImplementation(() => {
    const { command, refusal } = next();
    return {
      outcome: 'observed',
      state: 'S',
      startTime: processStartTime,
      command,
      ...(refusal === undefined || command !== null
        ? {}
        : { commandFailure: { error: errnoError(refusal), tool: '/bin/ps' } }),
    };
  });
  return { command, identity };
}

function stopOf(paths: DaemonPaths): Promise<unknown> {
  return stopRecordedDaemon(readDaemonStopIdentity(paths.infoPath), {
    paths,
    host: createTestHostEnvironment(),
  });
}

// The record and the child both end with the test.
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
    'EPERM',
    { reason: 'process-identity-read-denied', tool: '/bin/ps', errno: 'EPERM' },
    /process-identity-read-denied \(EPERM from \/bin\/ps\)/,
    /Check that \/bin\/ps can execute for this process, then retry\./,
  ],
  [
    'missing tool',
    'ENOENT',
    { reason: 'process-identity-tool-missing', tool: '/bin/ps', errno: 'ENOENT' },
    /process-identity-tool-missing \(ENOENT from \/bin\/ps\)/,
    /Install or restore the process-table tool, then retry\./,
  ],
] as const)(
  'stop discloses a %s identity read, pinned, without changing the verdict',
  async (_label, errno, unavailable, refusal, action) => {
    await withRecordedLiveDaemon(async (paths, pid, processStartTime) => {
      const { command, identity } = pinIdentitySeams(processStartTime, [
        { command: null, refusal: errno },
      ]);
      const send = vi.spyOn(transport, 'sendRequest');
      const signals = vi.spyOn(process, 'kill').mockImplementation(() => true);
      const error = await rejectionOf(stopOf(paths));
      expect(error.message).toMatch(refusal);
      expect(error.details).toMatchObject({
        reason: 'daemon-identity-read-refused',
        pid,
        terminationReason: 'identity-unverified',
        identityUnavailable: unavailable,
        retirement: { status: 'retained', reason: 'exit-unconfirmed' },
      });
      const hint = String(error.details?.hint);
      expect(hint).toMatch(action);
      // The hint names the action only; it infers no cause and prescribes no bypass.
      expect(hint).not.toMatch(/sandbox|escalat|outside the|bypass|privile|own means/i);
      // The verification read ran once, on the daemon's pid; nothing launched the tool again.
      expect(command.mock.calls.length + identity.mock.calls.length).toBe(1);
      expect(send).not.toHaveBeenCalled();
      expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
    });
  },
);

test('stop keeps the failed stage after a signal was already sent, and claims no silence', async () => {
  await withRecordedLiveDaemon(async (paths, pid, processStartTime) => {
    const now = { value: Date.now() };
    vi.spyOn(Date, 'now').mockImplementation(() => now.value);
    vi.mocked(sleep).mockImplementation(async () => {
      now.value += 80_000;
    });
    const signals = vi.spyOn(process, 'kill').mockImplementation(() => true);
    // The first verification names the daemon; the re-verification after the signal is refused.
    const { command, identity } = pinIdentitySeams(processStartTime, [
      { command: 'node /repo/dist/src/daemon.js' },
      { command: null, refusal: 'EPERM' },
    ]);
    const error = await rejectionOf(stopOf(paths));
    expect(error.message).toMatch(/process-identity-read-denied \(EPERM from \/bin\/ps\)/);
    expect(error.details).toMatchObject({
      reason: 'daemon-identity-read-refused',
      pid,
      processStartTime,
      terminationReason: 'identity-unverified',
      signal: 'SIGKILL',
      identityUnavailable: {
        reason: 'process-identity-read-denied',
        tool: '/bin/ps',
        errno: 'EPERM',
      },
      retirement: { status: 'retained', reason: 'exit-unconfirmed' },
    });
    const hint = String(error.details?.hint);
    expect(hint).toMatch(/Exit could not be confirmed\./);
    expect(hint).toMatch(/Check that \/bin\/ps can execute for this process, then retry\./);
    // A signal was already sent before the refused read, so the hint claims no silence.
    expect(hint).not.toMatch(/nothing was signaled|sandbox|escalat|bypass|privile/i);
    const sent = signals.mock.calls.filter(([, signal]) => signal !== 0);
    expect(sent.map(([, signal]) => signal)).toEqual(['SIGTERM']);
    expect(command.mock.calls.length + identity.mock.calls.length).toBe(2);
  });
});

test('stop keeps the unconfirmed retirement when its verification read answered', async () => {
  await withRecordedLiveDaemon(async (paths, _pid, processStartTime) => {
    // A readable command that is not this daemon's: verification fails, and no read was refused.
    pinIdentitySeams(processStartTime, [{ command: 'node /tmp/not-a-daemon.js' }]);
    const send = vi.spyOn(transport, 'sendRequest');
    const signals = vi.spyOn(process, 'kill').mockImplementation(() => true);
    await expect(stopOf(paths)).rejects.toMatchObject({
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
  // The record names no start time, so the stop never reads identity at all.
  const record = JSON.stringify({ pid: process.pid, ownership: 'detached' });
  fs.writeFileSync(paths.infoPath, record);
  const command = vi.spyOn(hostProcess, 'readProcessCommand');
  const send = vi.spyOn(transport, 'sendRequest');
  const signals = vi.spyOn(process, 'kill').mockImplementation(() => true);
  await expect(stopOf(paths)).rejects.toMatchObject({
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
