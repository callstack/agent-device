import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { withAppleRunnerProvider } from '@agent-device/apple-runner';
import { isRequestCanceledError } from '@agent-device/kernel/errors';
import { bindTestCommandHost, mkdtempForTestSync } from '@agent-device/test-kit';
import { IOS_TEST_SIMULATOR } from '../core/__tests__/apple-core-stub-helpers.ts';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../core/tool-provider.ts';
import { observeSimulatorBootTimeMs } from '../simulator-boot.ts';
import { buildDisplayReader } from './build.ts';
import { DisplayMiss, startDisplayReader } from './reader.ts';
import { createSimulatorDisplayRuntime, simulatorDisplay } from './runtime.ts';

vi.mock('./build.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./build.ts')>()),
  buildDisplayReader: vi.fn(),
}));
vi.mock('./reader.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./reader.ts')>()),
  startDisplayReader: vi.fn(),
}));

vi.mock('../simulator-boot.ts', () => ({ observeSimulatorBootTimeMs: vi.fn() }));

bindTestCommandHost();

const device = { ...IOS_TEST_SIMULATOR, id: '00000000-0000-0000-0000-000000000042' };
const build = vi.mocked(buildDisplayReader);
const start = vi.mocked(startDisplayReader);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

function fixture() {
  const contents = mkdtempForTestSync('display-xcode-');
  const version = path.join(contents, 'version.plist');
  fs.writeFileSync(version, 'same build');
  const dir = path.join(contents, 'Developer');
  fs.mkdirSync(dir);
  vi.stubEnv('DEVELOPER_DIR', dir);
  const runtime = createSimulatorDisplayRuntime();
  const read = vi.fn(async () => ({
    png: Buffer.from('ok'),
    displayRotation: 'portrait' as const,
  }));
  const closed: string[] = [];
  build.mockResolvedValue('/compiled');
  start.mockImplementation((_, __, { udid: id }) => {
    const stopped = Promise.withResolvers<void>();
    return {
      read,
      stopped: stopped.promise,
      close() {
        closed.push(id);
        stopped.resolve();
        return stopped.promise;
      },
    };
  });
  const capture = (target = device, signal?: AbortSignal) =>
    runtime
      .bind({
        async captureScreenshot() {
          const frame = await simulatorDisplay.resolve()!(target, 1, signal);
          return frame ? { displayRotation: frame.displayRotation } : {};
        },
      })
      .captureScreenshot({ outPath: 'unused' });
  return { runtime, read, capture, closed, version };
}

test('prewarm and capture share a build, each device owns a reader, and each capture reads again', async () => {
  const { runtime, read, capture, closed } = fixture();
  const other = { ...device, id: device.id.slice(0, -1) + '3' };
  const pending = Promise.withResolvers<string>();
  build.mockReturnValueOnce(pending.promise);
  runtime.prewarm(device);
  const shot = capture();
  assert.equal(build.mock.calls.length, 1);
  pending.resolve('/compiled');
  assert.deepEqual(await shot, { displayRotation: 'portrait' });
  await capture();
  await capture(other);
  assert.deepEqual(
    start.mock.calls.map(([, , address]) => address.udid),
    [device.id, other.id],
  );
  assert.equal(read.mock.calls.length, 3);
  assert.equal(build.mock.calls.length, 1);
  await runtime.close();
  assert.deepEqual(closed, [device.id, other.id]);
});

test('replacing or rewriting Xcode at the same path invalidates the reader and its binary', async () => {
  const { runtime, capture, version } = fixture();
  const time = new Date('2026-01-02T03:04:05Z');
  fs.utimesSync(version, time, time);
  await capture();
  const replacement = version + '.new';
  fs.writeFileSync(replacement, 'same build');
  fs.utimesSync(replacement, time, time);
  fs.renameSync(replacement, version);
  await capture();
  fs.utimesSync(version, time, new Date(time.getTime() + 2000));
  await capture();
  await capture();
  assert.equal(build.mock.calls.length, 3);
  assert.equal(start.mock.calls.length, 3);
  fs.unlinkSync(version);
  assert.deepEqual(await capture(), {});
  await runtime.close();
});

test('a toolchain change during a build cannot start the previous generation', async () => {
  const { runtime, capture, version } = fixture();
  const pending = Promise.withResolvers<string>();
  build.mockReturnValueOnce(pending.promise);
  const shot = capture();
  fs.utimesSync(version, new Date(0), new Date(0));
  pending.resolve('/stale');
  assert.deepEqual(await shot, {});
  assert.equal(start.mock.calls.length, 0);
  assert.deepEqual(await capture(), { displayRotation: 'portrait' });
  assert.equal(start.mock.calls[0]?.[0], '/compiled');
  await runtime.close();
});

test('the same UDID in different simulator sets never shares a display reader', async () => {
  const { runtime, capture } = fixture();
  for (const simulatorSetPath of [undefined, '/set one', '/set two', '/set one', undefined]) {
    assert.deepEqual(await capture({ ...device, simulatorSetPath }), {
      displayRotation: 'portrait',
    });
  }
  assert.deepEqual(
    start.mock.calls.map(([, , address]) => address.simulatorSetPath),
    [undefined, '/set one', '/set two'],
  );
  assert.equal(build.mock.calls.length, 1);
  await runtime.close();
});

test('scoped providers and invalid target ids cannot start or use a local reader', async () => {
  const { runtime, capture } = fixture();
  const check = async (target = device) => {
    runtime.prewarm(target);
    assert.deepEqual(await capture(target), {});
  };
  await withAppleToolProvider(createLocalAppleToolProvider(), () => check());
  await withAppleRunnerProvider(
    async () => ({}),
    { deviceId: device.id },
    () => check(),
  );
  await check({ ...device, id: 'booted' });
  assert.equal(build.mock.calls.length, 0);
  assert.equal(start.mock.calls.length, 0);
  await runtime.close();
});

test('a stale display retires the reader without penalizing a new boot at the same address', async () => {
  const { runtime, read, capture, closed } = fixture();
  read.mockRejectedValueOnce(new DisplayMiss('stale-display'));
  assert.deepEqual(await capture(), {});
  assert.deepEqual(closed, [device.id]);
  assert.deepEqual(await capture(), { displayRotation: 'portrait' });
  assert.equal(start.mock.calls.length, 2);
  assert.equal(build.mock.calls.length, 1);
  await runtime.close();
});

test('an unsupported layout skips only that device and probes for a later boot once per cooldown', async () => {
  vi.useFakeTimers();
  const { runtime, read, capture } = fixture();
  const now = Date.now();
  const boot = vi.mocked(observeSimulatorBootTimeMs);
  read.mockRejectedValueOnce(new DisplayMiss('unsupported-layout'));
  assert.deepEqual(await capture(), {});
  await vi.advanceTimersByTimeAsync(120_000);
  assert.deepEqual(await capture({ ...device, id: device.id.slice(0, -1) + '3' }), {
    displayRotation: 'portrait',
  });
  assert.equal(boot.mock.calls.length, 0);
  boot
    .mockResolvedValueOnce({ observed: false, reason: 'unobserved' })
    .mockResolvedValueOnce({ observed: true, bootedAtMs: now - 1000 })
    .mockResolvedValueOnce({ observed: true, bootedAtMs: now + 1000 });
  assert.deepEqual(await capture(), {});
  await vi.advanceTimersByTimeAsync(59_999);
  assert.deepEqual(await capture(), {});
  assert.equal(boot.mock.calls.length, 1);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(await capture(), {});
  assert.equal(boot.mock.calls.length, 2);
  assert.equal(start.mock.calls.length, 2);
  await vi.advanceTimersByTimeAsync(60_000);
  assert.deepEqual(await capture(), { displayRotation: 'portrait' });
  assert.equal(start.mock.calls.length, 3);
  assert.equal(build.mock.calls.length, 1);
  await runtime.close();
});

test('cancellation during the boot probe leaves the unsupported layout blocked', async () => {
  const { runtime, read, capture } = fixture();
  read.mockRejectedValueOnce(new DisplayMiss('unsupported-layout'));
  assert.deepEqual(await capture(), {});
  const controller = new AbortController();
  const boot = vi.mocked(observeSimulatorBootTimeMs);
  boot.mockImplementationOnce(async () => {
    controller.abort();
    return { observed: true, bootedAtMs: Date.now() + 1000 };
  });
  await assert.rejects(capture(device, controller.signal), isRequestCanceledError);
  assert.deepEqual(await capture(), {});
  assert.equal(boot.mock.calls.length, 1);
  assert.equal(start.mock.calls.length, 1);
  await runtime.close();
});

test.each(['spawn-failed', 'read-timeout', 'pipe-closed', 'invalid-frame'] as const)(
  'a %s backs off and only a failed spawn invalidates the cached binary',
  async (reason) => {
    vi.useFakeTimers();
    const { runtime, read, capture } = fixture();
    read.mockRejectedValueOnce(new DisplayMiss(reason));
    assert.deepEqual(await capture(), {});
    await vi.advanceTimersByTimeAsync(59_999);
    assert.deepEqual(await capture(), {});
    assert.equal(start.mock.calls.length, 1);
    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual(await capture(), { displayRotation: 'portrait' });
    assert.equal(start.mock.calls.length, 2);
    assert.equal(build.mock.calls.length, reason === 'spawn-failed' ? 2 : 1);
    await runtime.close();
  },
);

test('cancelling a caller leaves the detached build alive until runtime shutdown', async () => {
  const { runtime, capture } = fixture();
  const controller = new AbortController();
  build.mockImplementationOnce(
    (_, signal) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  );
  const shot = capture(device, controller.signal);
  controller.abort();
  await assert.rejects(shot, isRequestCanceledError);
  const signal = build.mock.calls.at(0)?.[1];
  assert(signal);
  assert.equal(signal.aborted, false);
  await runtime.close();
  assert.equal(signal.aborted, true);
  assert.equal(start.mock.calls.length, 0);
});
