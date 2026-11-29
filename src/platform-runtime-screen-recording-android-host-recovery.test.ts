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

const playability = vi.hoisted(() => ({
  verdict: undefined as 'playable' | 'unplayable' | 'unknown' | undefined,
}));

vi.mock('@agent-device/capture-kit/recording-video', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@agent-device/capture-kit/recording-video')>();
  return {
    ...original,
    videoPlayability: async (...args: Parameters<typeof original.videoPlayability>) =>
      playability.verdict ?? (await original.videoPlayability(...args)),
  };
});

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
  const device: { ready: string; uptime: () => Promise<Answer> } = {
    ready: '1\nfile\ntrue\n',
    uptime: async () => result('12.50 40.00\n'),
  };
  const calls: string[][] = [];
  adbExecutor.override = async (args) => {
    calls.push(args);
    clock += 5_000;
    return args.join(' ').includes('sys.boot_completed')
      ? result(device.ready)
      : await device.uptime();
  };
  const observe = async () =>
    await (
      await createAndroidScreenRecordingTransport(android, createLiveTestHostEnvironment())
    ).observeBootTimeMs();
  const unobserved = { observed: false, reason: 'unobserved' };
  try {
    await expect(observe()).resolves.toEqual({ observed: true, bootedAtMs: 1_005_000 - 12_500 });
    expect(calls).toEqual([
      [
        'shell',
        'getprop sys.boot_completed; getprop ro.crypto.type; getprop sys.user.0.ce_available',
      ],
      ['shell', 'cat', '/proc/uptime'],
    ]);
    // A boot still in progress, or a file-encrypted device whose credential storage is locked or
    // does not say.
    for (const ready of ['\nfile\ntrue\n', '1\nfile\nfalse\n', '1\nfile\n\n']) {
      device.ready = ready;
      await expect(observe()).resolves.toEqual(unobserved);
    }
    // A device without file-based encryption has no credential storage to unlock.
    device.ready = '1\n\n\n';
    await expect(observe()).resolves.toMatchObject({ observed: true });
    device.ready = '1\nfile\ntrue\n';
    device.uptime = async () => result('', 'error: device offline', 1);
    await expect(observe()).resolves.toEqual(unobserved);
    device.uptime = async () => {
      throw new AppError('COMMAND_FAILED', 'adb timed out after 5000ms', { timeoutMs: 5000 });
    };
    await expect(observe()).resolves.toEqual(unobserved);
  } finally {
    adbExecutor.override = undefined;
    now.mockRestore();
  }
});

test.each([
  { verdict: 'playable', answer: { playable: true } },
  { verdict: 'unplayable', answer: { playable: false } },
  { verdict: 'unknown', answer: { playable: false, playabilityUnknown: true } },
] as const)(
  'a pulled copy the validator calls $verdict answers that',
  async ({ verdict, answer }) => {
    adbExecutor.override = async () => result('');
    playability.verdict = verdict;
    try {
      const transport = await createAndroidScreenRecordingTransport(
        android,
        createLiveTestHostEnvironment(),
      );
      const pulled = await transport.pullPlayable({
        remotePath: '/sdcard/capture.mp4',
        outputPath: '/tmp/c.mp4',
      });
      expect(pulled).toMatchObject({ exitCode: 0, ...answer });
      if (verdict !== 'unknown') expect(pulled).not.toHaveProperty('playabilityUnknown');
    } finally {
      adbExecutor.override = undefined;
      playability.verdict = undefined;
    }
  },
);
