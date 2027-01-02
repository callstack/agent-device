import { expect, test, vi } from 'vitest';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { addAndroidMedia } from './add-media.ts';

const device: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  target: 'mobile',
  booted: true,
};
const photo = {
  path: '/client/receipt.jpg',
  name: 'receipt',
  kind: 'photo',
  extension: 'jpg',
} as const;
const video = { path: '/client/clip', name: 'clip', kind: 'video', extension: 'mov' } as const;
const ok = { stdout: '', stderr: '', exitCode: 0 };
const READABLE_ROW = { ...ok, stdout: 'Row: 0 width=640, height=480\n' };

type Step = 'sdk' | 'user' | 'push' | 'scan' | 'query' | 'remove';

function stepOf(args: readonly string[]): Step {
  const command = args.join(' ');
  if (command.includes('ro.build.version.sdk')) return 'sdk';
  if (command.includes('am get-current-user')) return 'user';
  if (args[0] === 'push') return 'push';
  if (command.includes('scan_file')) return 'scan';
  if (command.includes('content query')) return 'query';
  if (command.includes('rm -f')) return 'remove';
  throw new Error(`unexpected adb call: ${command}`);
}

function adbHost(answers: Partial<Record<Step, typeof ok | (() => typeof ok)>> = {}) {
  const calls: Array<{ step: Step; args: readonly string[]; signal: AbortSignal | undefined }> = [];
  const runAdb = vi.fn(
    async (
      _device: DeviceInfo,
      args: readonly string[],
      _options: unknown,
      signal?: AbortSignal,
    ) => {
      const step = stepOf(args);
      calls.push({ step, args, signal });
      const defaults = {
        sdk: { ...ok, stdout: '35\n' },
        user: { ...ok, stdout: '0\n' },
        query: READABLE_ROW,
      };
      const answer = { ...defaults, ...answers }[step as 'sdk'] ?? ok;
      return typeof answer === 'function' ? (answer as () => typeof ok)() : answer;
    },
  );
  const host = { androidTools: { runAdb } } as unknown as PlatformRuntimeHost;
  return { host, calls, steps: () => calls.map((call) => call.step) };
}

const signal = () => new AbortController().signal;

test.each([
  [photo, /^receipt-[0-9a-f-]{36}\.jpg$/, 'Pictures', 'images'],
  [video, /^clip-[0-9a-f-]{36}\.mov$/, 'Movies', 'video'],
] as const)(
  'pushes, scans and confirms the $kind in the gallery',
  async (media, name, directory, table) => {
    const adb = adbHost();

    const result = await addAndroidMedia(adb.host, device, media, signal());

    expect(result.fileName).toMatch(name);
    const devicePath = `/storage/emulated/0/${directory}/${result.fileName}`;
    expect(adb.steps()).toEqual(['sdk', 'user', 'push', 'scan', 'query']);
    expect(adb.calls[2]?.args).toEqual(['push', media.path, devicePath]);
    expect(adb.calls[3]?.args.join(' ')).toContain(devicePath);
    expect(adb.calls[4]?.args.join(' ')).toContain(`content://media/external/${table}/media`);
    expect(adb.calls[4]?.args.join(' ')).toContain(result.fileName);
  },
);

test('gives two photos with one name two files', async () => {
  const adb = adbHost();
  const first = await addAndroidMedia(adb.host, device, photo, signal());
  const second = await addAndroidMedia(adb.host, device, photo, signal());
  expect(first.fileName).not.toBe(second.fileName);
});

test.each([
  ['my receipt (1)', 'my_receipt_1_'],
  [`it's "$(reboot)"; rm`, 'it_s_reboot_rm'],
  ['.hidden', 'hidden'],
  ['-rf', 'rf'],
  ['фото', 'photo'],
  ['a'.repeat(300), 'a'.repeat(100)],
])('stores %j under a name of plain characters', async (name, stem) => {
  const adb = adbHost();
  const { fileName } = await addAndroidMedia(adb.host, device, { ...photo, name }, signal());
  expect(fileName.replace(/-[0-9a-f-]{36}\.jpg$/, '')).toBe(stem);
});

test.each([
  ['no width and height', { ...ok, stdout: 'Row: 0 width=NULL, height=NULL\n' }],
  ['no row', { ...ok, stdout: 'No result found.\n' }],
  ['a zero size', { ...ok, stdout: 'Row: 0 width=0, height=0\n' }],
])('removes the pushed file when the gallery reports %s', async (_label, query) => {
  const adb = adbHost({ query });

  await expect(addAndroidMedia(adb.host, device, photo, signal())).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'media-photo-not-readable' },
  });

  expect(adb.steps()).toEqual(['sdk', 'user', 'push', 'scan', 'query', 'remove']);
  expect(adb.calls[5]?.args.join(' ')).toContain(adb.calls[2]!.args[2]);
});

test('removes a video without a picture and names it in the error', async () => {
  const adb = adbHost({ query: { ...ok, stdout: 'Row: 0 width=NULL, height=NULL\n' } });

  await expect(addAndroidMedia(adb.host, device, video, signal())).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: 'Android could not read the video',
    details: { reason: 'media-video-not-readable' },
  });

  expect(adb.steps().at(-1)).toBe('remove');
});

test.each(['push', 'scan', 'query'] as const)(
  'removes the pushed file and keeps the error when %s fails',
  async (step) => {
    const adb = adbHost({ [step]: { stdout: '', stderr: 'device offline', exitCode: 1 } });

    await expect(addAndroidMedia(adb.host, device, photo, signal())).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: { stderr: 'device offline', exitCode: 1 },
    });

    expect(adb.steps().at(-1)).toBe('remove');
  },
);

test.each([
  ['fails', () => ({ ...ok, exitCode: 1 })],
  [
    'throws',
    () => {
      throw new Error('remove failed');
    },
  ],
])('keeps the first error and names the file when the removal %s', async (_label, remove) => {
  const adb = adbHost({ scan: { stdout: '', stderr: 'scan failed', exitCode: 1 }, remove });
  await expect(addAndroidMedia(adb.host, device, photo, signal())).rejects.toMatchObject({
    details: {
      stderr: 'scan failed',
      leftOnDevice: expect.stringMatching(/^\/storage\/emulated\/0\/Pictures\/receipt-/),
    },
  });
});

test('removes a photo whose request is cancelled during the push', async () => {
  const controller = new AbortController();
  const adb = adbHost({
    push: () => {
      controller.abort(new Error('cancelled'));
      throw controller.signal.reason;
    },
  });

  await expect(addAndroidMedia(adb.host, device, photo, controller.signal)).rejects.toThrow(
    'cancelled',
  );

  expect(adb.steps()).toEqual(['sdk', 'user', 'push', 'remove']);
  expect(adb.calls[3]?.signal?.aborted ?? false).toBe(false);
});

test('refuses Android 10 before the push', async () => {
  const adb = adbHost({ sdk: { ...ok, stdout: '29\n' } });

  await expect(addAndroidMedia(adb.host, device, photo, signal())).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    message: expect.stringContaining('Android 11'),
    details: { reason: 'media-android-version-unsupported', sdk: 29, dispatched: 'no' },
  });
  expect(adb.steps()).toEqual(['sdk']);
});

test.each([
  ['sdk', 'Reading the Android version failed'],
  ['user', 'Reading the Android user failed'],
] as const)('fails before the push when the %s answer is not a number', async (step, message) => {
  const adb = adbHost({ [step]: { ...ok, stdout: 'unknown\n' } });
  await expect(addAndroidMedia(adb.host, device, photo, signal())).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message,
  });
  expect(adb.steps().at(-1)).toBe(step);
});

test('refuses before the push when a second Android user is in the foreground', async () => {
  const adb = adbHost({ user: { ...ok, stdout: '10\n' } });
  await expect(addAndroidMedia(adb.host, device, photo, signal())).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    details: { reason: 'media-android-secondary-user', dispatched: 'no' },
  });
  expect(adb.steps()).toEqual(['sdk', 'user']);
});

test('fails before the push when the Android version cannot be read', async () => {
  const adb = adbHost({ sdk: { stdout: '', stderr: 'device offline', exitCode: 1 } });

  await expect(addAndroidMedia(adb.host, device, photo, signal())).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { stderr: 'device offline' },
  });
  expect(adb.steps()).toEqual(['sdk']);
});
