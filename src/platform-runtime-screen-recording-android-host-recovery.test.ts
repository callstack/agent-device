import { expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { createAndroidScreenRecordingTransport } from './platform-runtime-screen-recording-android-host.ts';
import './platform-runtime-android-adb-host.ts';
import { createLiveTestHostEnvironment } from '@agent-device/test-kit';

type Answer = { stdout: string; stderr: string; exitCode: number | null };

const adbExecutor = vi.hoisted(() => ({
  override: undefined as
    | ((
        args: string[],
        options?: Readonly<{ timeoutMs?: number; signal?: AbortSignal }>,
      ) => Promise<{ stdout: string; stderr: string; exitCode: number | null }>)
    | undefined,
}));

vi.mock('@agent-device/platform-android/mechanics', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@agent-device/platform-android/mechanics')>();
  return {
    ...original,
    resolveAndroidAdbExecutor: (...args: Parameters<typeof original.resolveAndroidAdbExecutor>) =>
      adbExecutor.override ?? original.resolveAndroidAdbExecutor(...args),
  };
});

const android = {
  platform: 'android' as const,
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator' as const,
  target: 'mobile' as const,
  booted: true,
};

function result(stdout = '', stderr = '', exitCode: number | null = 0): Answer {
  return { stdout, stderr, exitCode };
}

test('places the current boot from the device uptime once its storage is readable', async () => {
  // The host clock moves while the device answers, so a boot read off the clock after the reply
  // would land later than the probe that sampled the uptime.
  let clock = 1_000_000;
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const bootId = 'c1f3a6de-5b2e-4f7a-9d0e-2a4b6c8d0e1f';
  const device: { ready: string; answer: () => Promise<Answer> } = {
    ready: '1\nfile\ntrue\n',
    answer: async () => result(`${device.ready}${bootId}\n12.50 40.00\n1\n`),
  };
  const calls: string[][] = [];
  adbExecutor.override = async (args) => {
    calls.push(args);
    clock += 5_000;
    return await device.answer();
  };
  const observe = async () =>
    await (
      await createAndroidScreenRecordingTransport(android, createLiveTestHostEnvironment())
    ).observeBootTimeMs();
  const unobserved = { observed: false, reason: 'unobserved' };
  try {
    await expect(observe()).resolves.toEqual({
      observed: true,
      bootedAtMs: 1_000_000 - 12_500,
      bootId,
    });
    // One shell, so a reboot between the facts cannot pair one boot's readiness with another's uptime.
    expect(calls).toEqual([
      [
        'shell',
        'getprop sys.boot_completed; getprop ro.crypto.type; getprop sys.user.0.ce_available; ' +
          "cat /proc/sys/kernel/random/boot_id; cat /proc/uptime; grep -c ' /storage/emulated ' /proc/mounts",
      ],
    ]);
    // A boot still in progress, or a file-encrypted device whose credential storage is locked or
    // does not say.
    for (const ready of ['\nfile\ntrue\n', '1\nfile\nfalse\n', '1\nfile\n\n']) {
      device.ready = ready;
      await expect(observe()).resolves.toEqual(unobserved);
    }
    // A device without file-based encryption has no credential storage to unlock.
    device.ready = '1\n\n\n';
    await expect(observe()).resolves.toMatchObject({ observed: true, bootId });
    // A boot without an id, or without an uptime, names nothing, even with storage mounted.
    device.answer = async () => result('1\nfile\ntrue\n\n12.50 40.00\n1\n');
    await expect(observe()).resolves.toEqual(unobserved);
    device.answer = async () => result(`1\nfile\ntrue\n${bootId}\n\n1\n`);
    await expect(observe()).resolves.toEqual(unobserved);
    // Emulated storage not mounted yet: grep counts no mount there and exits 1.
    device.answer = async () => result(`1\nfile\ntrue\n${bootId}\n12.50 40.00\n0\n`, '', 1);
    await expect(observe()).resolves.toEqual(unobserved);
    device.answer = async () => result(`1\nfile\ntrue\n${bootId}\n12.50 40.00\n0\n`);
    await expect(observe()).resolves.toEqual(unobserved);
    device.answer = async () => result('', 'error: device offline', 1);
    await expect(observe()).resolves.toEqual(unobserved);
    device.answer = async () => {
      throw new AppError('COMMAND_FAILED', 'adb timed out after 5000ms', { timeoutMs: 5000 });
    };
    await expect(observe()).resolves.toEqual(unobserved);
  } finally {
    adbExecutor.override = undefined;
    now.mockRestore();
  }
});
