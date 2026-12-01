import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { beforeEach, test, vi } from 'vitest';
import { isCommandTimeoutError } from '@agent-device/host-kit/command';
import { AppError, isRequestCanceledError } from '@agent-device/kernel/errors';

const { mockRunCmdBackground } = vi.hoisted(() => ({ mockRunCmdBackground: vi.fn() }));

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return { ...actual, runCmdBackground: mockRunCmdBackground };
});

import { openVegaDeviceShell } from '../device-shell.ts';

const CLOSED_EXIT_CODE = 255;

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** A `vda -s <device> shell` the test answers by hand, plus the shell under test. */
function openShell() {
  const stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  const stdin = Object.assign(new EventEmitter(), { write: vi.fn() });
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stdin,
    kill: vi.fn(),
    unref: () => undefined,
  });
  mockRunCmdBackground.mockReturnValue({ child, wait: new Promise(() => undefined) });
  const vega = openVegaDeviceShell('/sdk/bin/vda', 'emulator-5556');
  // The developer-mode shell greets with a banner; the marker written at open swallows it, so a
  // test's own command is answered only after that marker is read back.
  stdout.emit('data', '__AGENT_DEVICE_VEGA_END_0__ 0\n');
  const written = () => stdin.write.mock.calls.map(([line]) => String(line));
  const markerOf = (line: string) => /__AGENT_DEVICE_VEGA_END_\d+__ \$\?/.exec(line)?.[0] ?? '';
  const answer = (stdoutText: string, exitCode: number) => {
    const line = written().at(-1)!;
    stdout.emit('data', `${stdoutText}${markerOf(line).replace('$?', String(exitCode))}\n`);
  };
  return { vega, child, stdout, stdin, written, answer };
}

beforeEach(() => {
  mockRunCmdBackground.mockReset();
});

test('run answers a command with the output before its marker and the exit code after it', async () => {
  const { vega, written, answer } = openShell();

  const running = vega.run('uname -n');
  await flush();
  assert.match(written().at(-1)!, /^uname -n 2>\/dev\/null; echo /);
  answer('firestick-07724625f7ebf14e\n', 0);

  assert.deepEqual(await running, {
    stdout: 'firestick-07724625f7ebf14e\n',
    stderr: '',
    exitCode: 0,
  });
});

test('a command canceled before it is written rejects without reaching the device', async () => {
  const { vega, written } = openShell();
  const controller = new AbortController();
  controller.abort();
  const writtenBefore = written().length;

  await assert.rejects(vega.run('uname -n', { signal: controller.signal }), isRequestCanceledError);
  assert.equal(written().length, writtenBefore);
});

test('a command whose caller cancels while it runs rejects and ends the shell', async () => {
  const { vega, child, written } = openShell();
  const controller = new AbortController();

  const running = vega.run('loggingctl log -f', { signal: controller.signal });
  await flush();
  const writtenBefore = written().length;
  controller.abort();

  await assert.rejects(running, isRequestCanceledError);
  assert.equal(child.kill.mock.calls.length, 1);
  assert.equal(vega.isClosed, true);
  assert.equal(written().length, writtenBefore);
});

/**
 * A timed-out command rejects with the same typed error `runCmd` raises, so a caller classifies a
 * timed-out device command the same way whichever route it took, rather than reading the shell's
 * partial output as a normal reply.
 */
test('a command that outlives its timeout rejects as a timeout and ends the shell', async () => {
  vi.useFakeTimers();
  try {
    const { vega, child } = openShell();

    const running = vega.run('loggingctl log -f', { timeoutMs: 1_000 });
    running.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);

    await assert.rejects(
      running,
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'COMMAND_FAILED' &&
        error.details?.timeoutMs === 1_000 &&
        /timed out after 1000ms/.test(error.message),
    );
    assert.equal(child.kill.mock.calls.length, 1);
    assert.equal(vega.isClosed, true);
  } finally {
    vi.useRealTimers();
  }
});

/**
 * A queued command's deadline runs from the call, not from the moment the shell frees up: a request
 * that has already timed out behind earlier work must not reach the device at all.
 */
test('a command whose timeout passed while it was queued never reaches the device', async () => {
  vi.useFakeTimers();
  try {
    const { vega, written } = openShell();

    const blocking = vega.run('loggingctl log -f');
    blocking.catch(() => undefined);
    const queued = vega.run('uname -n', { timeoutMs: 500 });
    queued.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(500);

    await assert.rejects(queued, (error: unknown) => isCommandTimeoutError(error));
    assert.deepEqual(
      written()
        .slice(1)
        .map((line) => line.split(' ')[0]),
      ['loggingctl'],
      'only the command already running was written',
    );
  } finally {
    vi.useRealTimers();
  }
});

test('a command canceled while it was queued never reaches the device', async () => {
  const { vega, written } = openShell();
  const controller = new AbortController();

  const blocking = vega.run('loggingctl log -f');
  blocking.catch(() => undefined);
  const queued = vega.run('uname -n', { signal: controller.signal });
  await flush();
  controller.abort();

  await assert.rejects(queued, isRequestCanceledError);
  assert.deepEqual(
    written()
      .slice(1)
      .map((line) => line.split(' ')[0]),
    ['loggingctl'],
    'only the command already running was written',
  );
});

test('a command asked after the shell exited answers the closed exit code without writing', async () => {
  const { vega, child, written } = openShell();
  child.emit('exit');
  const writtenBefore = written().length;

  assert.deepEqual(await vega.run('uname -n'), {
    stdout: '',
    stderr: 'vda shell closed',
    exitCode: CLOSED_EXIT_CODE,
  });
  assert.equal(vega.isClosed, true);
  assert.equal(written().length, writtenBefore);
});

test('a shell whose input closed answers every later command as closed', async () => {
  const { vega, stdin, written } = openShell();
  stdin.emit('error', new Error('EPIPE'));
  const writtenBefore = written().length;

  assert.equal(vega.isClosed, true);
  assert.deepEqual(await vega.run('uname -n'), {
    stdout: '',
    stderr: 'vda shell closed',
    exitCode: CLOSED_EXIT_CODE,
  });
  assert.equal(written().length, writtenBefore);
});

test('a running command is answered with the closed exit code when the shell exits', async () => {
  const { vega, child, stdout } = openShell();

  const running = vega.run('loggingctl log -f');
  await flush();
  stdout.emit('data', '01-01 00:00:01 I/Activity: up\n');
  child.emit('exit');

  assert.deepEqual(await running, {
    stdout: '01-01 00:00:01 I/Activity: up\n',
    stderr: 'vda shell exited',
    exitCode: CLOSED_EXIT_CODE,
  });
});

test('a child that failed to spawn closes the shell with its own error message', async () => {
  const { vega, child } = openShell();
  child.emit('error', new Error('spawn EACCES'));

  assert.equal(vega.isClosed, true);
  assert.deepEqual(await vega.run('uname -n'), {
    stdout: '',
    stderr: 'vda shell closed',
    exitCode: CLOSED_EXIT_CODE,
  });
});

test('a second command waits for the first to be answered before it reaches the device', async () => {
  const { vega, stdout, written } = openShell();

  const first = vega.run('echo one');
  const second = vega.run('echo two');
  await flush();
  const firstMarker = /__AGENT_DEVICE_VEGA_END_\d+__/.exec(written().at(-1)!)![0];
  assert.deepEqual(written().slice(1), ['echo one 2>/dev/null; echo ' + firstMarker + ' $?\n']);

  stdout.emit('data', `one\n${firstMarker} 0\n`);
  assert.equal((await first).stdout, 'one\n');

  await flush();
  const secondMarker = /__AGENT_DEVICE_VEGA_END_\d+__/.exec(written().at(-1)!)![0];
  assert.notEqual(secondMarker, firstMarker);
  stdout.emit('data', `two\n${secondMarker} 0\n`);
  assert.equal((await second).stdout, 'two\n');
});
