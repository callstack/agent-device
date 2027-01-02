import { simulatorAddressFor } from '../core/simctl.ts';
import { IOS_TEST_SIMULATOR } from '../core/__tests__/apple-core-stub-helpers.ts';
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { test, vi } from 'vitest';
import { PNG } from '@agent-device/capture-kit/png';
import { runCmdBackground } from '@agent-device/host-kit/command';
import { isRequestCanceledError } from '@agent-device/kernel/errors';
import { startDisplayReader } from './reader.ts';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmdBackground: vi.fn(),
}));

const png = PNG.sync.write(new PNG({ width: 4, height: 2 }));

function reply(sequence: number) {
  const header = Buffer.alloc(32);
  header.write('ADP1');
  [sequence, png.length, 6, 12, 3, 1, 3].forEach((value, i) =>
    header.writeUInt32BE(value, i * 4 + 4),
  );
  return Buffer.concat([header, png]);
}

function pipes(spawned = true, simulatorSetPath?: string) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new ChildProcess(), { stdin, stdout, pid: spawned ? 42 : undefined });
  const stopped = Promise.withResolvers<void>();
  vi.mocked(runCmdBackground).mockImplementationOnce((_, args, options) => {
    assert.deepEqual(args, ['/xcode', 'target', ...(simulatorSetPath ? [simulatorSetPath] : [])]);
    assert.equal(options?.captureOutput, false);
    options?.signal?.addEventListener('abort', () => stopped.resolve(), { once: true });
    return { child, wait: stopped.promise.then(() => ({ stdout: '', stderr: '', exitCode: 0 })) };
  });
  const reader = startDisplayReader(
    '/binary',
    '/xcode',
    simulatorAddressFor({ ...IOS_TEST_SIMULATOR, id: 'target', simulatorSetPath }),
  );
  return { reader, stdin, stdout, stopped };
}

test('a custom device set is passed as one reader argument', async () => {
  await pipes(true, '/path with spaces').reader.close();
});

test('binary replies survive fragmentation and an unsupported density leaves the next frame eligible', async () => {
  const { reader, stdin, stdout } = pipes();
  try {
    const unsupported = reader.read(2);
    assert.deepEqual(stdin.read(), Buffer.from('414450310000000100000002', 'hex'));
    const miss = Buffer.alloc(32);
    miss.write('ADP1');
    miss.writeUInt32BE(1, 4);
    stdout.write(miss);
    assert.equal(await unsupported, undefined);
    const frame = reader.read(1);
    const bytes = reply(2);
    for (const chunk of [bytes.subarray(0, 12), bytes.subarray(12, 40), bytes.subarray(40)]) {
      stdout.write(chunk);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(await frame, { png, displayRotation: 'landscape-right' });
  } finally {
    await reader.close();
  }
});

test.each([
  ['protocol', 0, 0],
  ['sequence', 4, 2],
  ['oversize', 8, 32 * 1024 * 1024 + 1],
  ['orientation', 24, 4],
  ['signature', 32, 0],
] as const)('rejects a bad %s and refuses to reuse that pipe', async (_, offset, value) => {
  const { reader, stdout } = pipes();
  const frame = reader.read(1);
  const bytes = reply(1);
  bytes.writeUInt32BE(value, offset);
  stdout.write(bytes);
  await assert.rejects(frame, { reason: 'invalid-frame' });
  await reader.stopped;
  await assert.rejects(reader.read(1), { reason: 'pipe-closed' });
});

test('the helper distinguishes an unsupported layout from a stale boot', async () => {
  const { reader, stdout } = pipes();
  const frame = reader.read(1);
  const bytes = reply(1).subarray(0, 32);
  bytes.writeUInt32BE(0xfffffffe, 8);
  stdout.write(bytes);
  await assert.rejects(frame, { reason: 'unsupported-layout' });
  await reader.stopped;
});

test('a process without a pid failed to spawn', async () => {
  const { reader } = pipes(false);
  await assert.rejects(reader.read(1), { reason: 'spawn-failed' });
  await reader.close();
});

test('an invalidated boot or unstable surface retires the reader as a transient miss', async () => {
  const { reader, stdout } = pipes();
  const frame = reader.read(1);
  const bytes = reply(1).subarray(0, 32);
  bytes.writeUInt32BE(0xffffffff, 8);
  stdout.write(bytes);
  await assert.rejects(frame, { reason: 'stale-display' });
  await reader.stopped;
});

test('cancellation discards a partial transfer and cannot answer a later request', async () => {
  const { reader, stdout } = pipes();
  const controller = new AbortController();
  const frame = reader.read(1, controller.signal);
  stdout.write(reply(1).subarray(0, 40));
  controller.abort();
  await assert.rejects(frame, isRequestCanceledError);
  await reader.stopped;
  await assert.rejects(reader.read(1), { reason: 'pipe-closed' });
});

test('an exited child or a broken input pipe settles a pending capture without more bytes', async () => {
  for (const end of ['exit', 'error']) {
    const { reader, stdin, stopped } = pipes();
    const frame = reader.read(1);
    if (end === 'exit') stopped.resolve();
    else stdin.emit('error', new Error('broken pipe'));
    await assert.rejects(frame, { reason: 'pipe-closed' });
    await reader.stopped;
  }
});

test.each([true, false])(
  'the read deadline allows extra time only for the first frame (first=%s)',
  async (first) => {
    vi.useFakeTimers();
    try {
      const { reader, stdout } = pipes();
      if (!first) {
        const launch = reader.read(1);
        await vi.advanceTimersByTimeAsync(1_500);
        stdout.write(reply(1));
        assert.ok(await launch);
      }
      const failed = assert.rejects(reader.read(1), { reason: 'read-timeout' });
      await vi.advanceTimersByTimeAsync(first ? 2_000 : 1_000);
      await failed;
      await reader.stopped;
    } finally {
      vi.useRealTimers();
    }
  },
);
