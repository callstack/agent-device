import { readFile, writeFile } from 'node:fs/promises';
import { mkdtempForTest } from '@agent-device/test-kit';
import { expect, test, vi } from 'vitest';
import { limrunRuntimeDependencies } from './provider-plugin-host-capabilities.fixtures.ts';
import { createPerfRuntimeHost } from './platform-runtime-perf-host.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { providerRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { createProviderHostCapabilities } from './provider-plugin-host-capabilities.ts';

const device: DeviceInfo = {
  platform: 'android',
  id: 'limrun:android:perf-test',
  name: 'Limrun Android',
  kind: 'emulator',
  target: 'mobile',
  booted: true,
};

// Any unscoped operation must fail instead of accidentally reaching a local device.
vi.mock('@agent-device/host-kit/command', async (original) => ({
  ...(await original<typeof import('@agent-device/host-kit/command')>()),
  runCmd: async () => {
    throw new Error('Local ADB must not run');
  },
}));

test('Limrun performance reads use the provider ADB and collect heap artifacts', async () => {
  const dependencies = await limrunRuntimeDependencies({ env: process.env, cwd: process.cwd() });
  const host = createPerfRuntimeHost().android;
  const dir = await mkdtempForTest('limrun-perf-');
  let remoteHeap: string | undefined;
  let frameWindowCleared = false;
  const operations = await dependencies.android.bindPerformance(
    device,
    {
      route: { androidAdbRoute: true },
      exec: async (args) => {
        const ok = { exitCode: 0, stdout: '', stderr: '' };
        switch (args.join(' ')) {
          case 'shell dumpsys meminfo com.example.app':
            return {
              ...ok,
              stdout: 'TOTAL PSS: 52000 TOTAL RSS: 100112 TOTAL SWAP PSS: 0',
            };
          case 'shell dumpsys gfxinfo com.example.app framestats':
            return {
              ...ok,
              stdout: 'Total frames rendered: 100\nJanky frames: 5 (5.0%)',
            };
          case 'shell dumpsys display':
            return { ...ok, stdout: '  mActiveRenderFrameRate=30.000002\n' };
          case 'shell dumpsys gfxinfo com.example.app reset':
            frameWindowCleared = true;
            return ok;
          case 'shell pidof com.example.app':
            return { ...ok, stdout: '123' };
        }
        if (args.slice(0, 4).join(' ') === 'shell am dumpheap com.example.app') {
          remoteHeap = args[4];
          return ok;
        }
        if (args[0] === 'pull' && args[1] === remoteHeap) {
          await writeFile(args[2]!, 'JAVA PROFILE 1.0.3\0');
          return ok;
        }
        if (args.slice(0, 3).join(' ') === 'shell rm -f' && args[3] === remoteHeap) {
          remoteHeap = undefined;
          return ok;
        }
        throw new Error(`Unexpected remote call: ${args.join(' ')}`);
      },
    },
    host,
    providerRuntimeOwner('limrun', 'default'),
  );
  await expect(operations.perfMemorySample!({ appId: 'com.example.app' })).resolves.toMatchObject({
    metric: { available: true, totalPssKb: 52000, totalRssKb: 100112 },
    sampling: { method: 'adb-shell-dumpsys-meminfo' },
  });
  await expect(operations.perfFrames!({ appId: 'com.example.app' })).resolves.toMatchObject({
    metric: {
      available: true,
      totalFrameCount: 100,
      droppedFrameCount: 5,
      refreshRateHz: 30,
      frameDeadlineMs: 33.3,
    },
  });
  expect(frameWindowCleared).toBe(true);
  const heap = `${dir}/heap.hprof`;
  await expect(
    operations.perfMemorySnapshot!({
      appId: 'com.example.app',
      artifactsDir: dir,
      outPath: heap,
    }),
  ).resolves.toMatchObject({ artifact: { available: true, path: heap, pid: 123 } });
  expect(await readFile(heap, 'utf8')).toBe('JAVA PROFILE 1.0.3\0');
  expect(remoteHeap).toBeUndefined();
});

const REMOTE_PROFILE = /\/data\/local\/tmp\/agent-device-com\.example\.app-[\w-]+-cpu\.perf\.data/;

test('a lease native capture stops and cleans up through the lease ADB in later requests', async () => {
  const android = await createProviderHostCapabilities({
    env: process.env,
    cwd: process.cwd(),
  }).loadAndroid();
  const dir = await mkdtempForTest('lease-native-perf-');
  const remoteFiles = new Set<string>();
  let leaseOpen = true;
  let closedLeaseCalls = 0;
  let removalRefused = false;
  let removalStatusLost = false;
  let pulls = 0;
  let profilerStops = 0;
  let profilerRunning = false;
  const ok = { exitCode: 0, stdout: '', stderr: '' };
  const answerProbe = (line: string) => {
    if (line === 'shell pidof com.example.app') return { ...ok, stdout: '123' };
    if (line.includes('command -v')) return { ...ok, stdout: '/system/bin/simpleperf' };
    return undefined;
  };
  const answerProfiler = (line: string, remote: string | undefined) => {
    if (remote && line.includes('simpleperf') && line.includes('record')) {
      remoteFiles.add(remote);
      profilerRunning = true;
      return { ...ok, stdout: '4242' };
    }
    if (!line.includes('kill -INT')) return undefined;
    profilerStops += 1;
    profilerRunning = false;
    return ok;
  };
  const removeRemoteFile = (remote: string) => {
    if (removalRefused) return { ...ok, exitCode: 1 };
    remoteFiles.delete(remote);
    if (removalStatusLost) throw new Error('adb: command timed out');
    return ok;
  };
  const answerRemoteFile = async (args: readonly string[], remote: string) => {
    if (args.join(' ').includes('stat -c %s'))
      return { ...ok, stdout: remoteFiles.has(remote) ? '64' : '' };
    if (args[0] === 'pull' && remoteFiles.has(remote)) {
      pulls += 1;
      await writeFile(args[2]!, Buffer.alloc(64));
      return ok;
    }
    if (args.slice(0, 3).join(' ') === 'shell rm -f') return removeRemoteFile(remote);
    return undefined;
  };
  const exec = async (args: readonly string[]) => {
    if (!leaseOpen) {
      closedLeaseCalls += 1;
      throw new Error('ADC lease is closed.');
    }
    const line = args.join(' ');
    const remote = REMOTE_PROFILE.exec(line)?.[0];
    const answer =
      answerProbe(line) ??
      answerProfiler(line, remote) ??
      (remote ? await answerRemoteFile(args, remote) : undefined);
    if (answer) return answer;
    throw new Error(`Unexpected remote call: ${line}`);
  };
  const operations = await android.bindPerformance(
    device,
    { exec },
    createPerfRuntimeHost().android,
    providerRuntimeOwner('adc', 'default'),
  );
  const input = {
    sessionId: 'phone',
    appId: 'com.example.app',
    kind: 'simpleperf',
    mode: 'cpu-profile',
    fence: { token: 'fence', generation: 1 },
  } as const;

  // Each step runs after the start request returned, outside its ADB scope.
  const outPath = `${dir}/cpu.perf.data`;
  const stopped = (await operations.perfNativeCaptureStart({ ...input, outPath })).pendingHandle;
  const capture = stopped.transfer();
  await expect(capture.finish()).resolves.toMatchObject({
    status: 'completed',
    result: { kind: 'simpleperf', state: 'stopped', outPath, sizeBytes: 64 },
  });
  expect((await readFile(outPath)).byteLength).toBe(64);
  expect(profilerRunning).toBe(false);
  expect(remoteFiles.size).toBe(0);

  // An unconfirmed device file removal keeps the stop open, and the next stop re-drives it.
  removalRefused = true;
  const unconfirmed = (
    await operations.perfNativeCaptureStart({ ...input, outPath })
  ).pendingHandle.transfer();
  await expect(unconfirmed.finish()).resolves.toEqual({
    status: 'cleanup-pending',
    reason: 'cleanup-unconfirmed',
    message: 'Android profiler artifact cleanup failed',
  });
  expect(remoteFiles.size).toBe(1);
  removalRefused = false;
  await expect(unconfirmed.finish()).resolves.toMatchObject({ status: 'completed' });
  expect(remoteFiles.size).toBe(0);

  // The device ran the removal but its status never arrived. The retry keeps the download and
  // repeats only the idempotent removal: a full stop would wait for a file that is gone.
  removalStatusLost = true;
  const statusLost = (
    await operations.perfNativeCaptureStart({ ...input, outPath })
  ).pendingHandle.transfer();
  await expect(statusLost.finish()).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'cleanup-unconfirmed',
  });
  const pullsBeforeRetry = pulls;
  const stopsBeforeRetry = profilerStops;
  removalStatusLost = false;
  await expect(statusLost.finish()).resolves.toMatchObject({
    status: 'completed',
    result: { kind: 'simpleperf', state: 'stopped', outPath, sizeBytes: 64 },
  });
  expect(pulls).toBe(pullsBeforeRetry);
  expect(profilerStops).toBe(stopsBeforeRetry);

  const abandoned = (await operations.perfNativeCaptureStart({ ...input, outPath })).pendingHandle;
  await expect(abandoned.transfer().forceCleanup()).resolves.toEqual({ status: 'cleaned' });
  expect(profilerRunning).toBe(false);
  expect(remoteFiles.size).toBe(0);

  const disconnected = (await operations.perfNativeCaptureStart({ ...input, outPath }))
    .pendingHandle;
  leaseOpen = false;
  await expect(disconnected.transfer().forceCleanup()).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'cleanup-unconfirmed',
    message: 'Failed to stop Android simpleperf for com.example.app',
  });
  // The failure came from the closed lease connection, not from host adb.
  expect(closedLeaseCalls).toBe(1);
});
