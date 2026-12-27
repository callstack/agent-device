import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { withTestDeviceInventory } from '@agent-device/device-selection/inventory-gateways-fixtures';
import { withCommandExecutorOverride } from '@agent-device/host-kit/command';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  inventoryNamesakes,
  selectApplePhysicalDeviceRecorder,
  startAppleUsbCaptureRecording,
  UsbCaptureUnavailable,
  usbCaptureStartError,
} from './platform-runtime-screen-recording-apple-usb-capture-host.ts';
import { rememberCaptureSourceUid } from './platform-runtime-screen-recording-apple-usb-capture-sources.ts';

const hostRecorder = vi.hoisted(() => ({ startAppleHostRecorder: vi.fn() }));
const swiftHelper = vi.hoisted(() => ({ startSwiftHelper: vi.fn() }));
vi.mock('./platform-runtime-screen-recording-apple-host-recorder.ts', () => hostRecorder);
vi.mock('@agent-device/host-swift/swift-cache', () => ({
  compileSwiftSources: async () => '/cache/ios-usb-capture',
  startSwiftHelper: swiftHelper.startSwiftHelper,
}));

let home: string;

beforeEach(() => {
  hostRecorder.startAppleHostRecorder.mockReset();
  swiftHelper.startSwiftHelper.mockReset();
  // The capture source store lives under the home directory.
  home = mkdtempForTestSync('usb-capture-sources-');
  vi.stubEnv('HOME', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const HELPER_SOURCE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../packages/host-swift/swift/ios-usb-capture.swift',
);

function exitedWith(exitCode: number) {
  return usbCaptureStartError({
    kind: 'exited',
    result: { stdout: '', stderr: 'helper said why', exitCode },
  });
}

/** The exit code the helper declares for each `CaptureExit` case. */
function helperExitCodes(): Record<string, number> {
  const source = fs.readFileSync(HELPER_SOURCE, 'utf8');
  const cases = source.matchAll(/^\s*case (\w+) = (\d+)$/gm);
  return Object.fromEntries([...cases].map(([, name, code]) => [name, Number(code)]));
}

test('each start failure the helper declares maps to a fallback or a typed reason', () => {
  const codes = helperExitCodes();
  const fallbacks = [
    ['deviceNotFound', 'ios_usb_capture_device_not_found'],
    ['deviceAmbiguous', 'ios_usb_capture_device_name_shared'],
    ['noFrames', 'ios_usb_capture_no_frames'],
    ['permissionDenied', 'ios_usb_capture_camera_access_not_authorized'],
    ['startBusy', 'ios_usb_capture_start_busy'],
  ] as const;
  for (const [name, reason] of fallbacks) {
    expect(codes[name], `CaptureExit.${name}`).toBeTypeOf('number');
    const error = exitedWith(codes[name]!);
    expect(error).toBeInstanceOf(UsbCaptureUnavailable);
    expect(error).toMatchObject({ reason });
  }
  expect(exitedWith(codes.startLockUnusable!)).toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'ios_usb_capture_start_lock_unusable', retriable: false },
  });
});

test('an exit the helper gives no reason for keeps its code and stderr', () => {
  const error = exitedWith(helperExitCodes().startFailed!);
  expect(error.message).toBe('iOS USB screen capture exited with code 8: helper said why');
  expect(error).not.toMatchObject({ details: { reason: expect.anything() } });
});

test('a helper that failed to launch keeps its own error', () => {
  const launch = new Error('spawn ENOENT');
  expect(usbCaptureStartError({ kind: 'failed', error: launch })).toBe(launch);
});

function iphone(id: string): DeviceInfo {
  return {
    platform: 'apple',
    id,
    name: 'iPhone',
    kind: 'device',
    target: 'mobile',
    appleOs: 'ios',
    iosPhysicalDeviceBackend: 'coredevice',
    booted: true,
  };
}

const HOST_MAC: DeviceInfo = {
  platform: 'apple',
  id: 'host-macos-local',
  name: 'iPhone',
  kind: 'device',
  target: 'desktop',
  appleOs: 'macos',
  booted: true,
};

/** IORegistry output with one USB device per serial number. */
function usbRegistry(serials: readonly string[]): string {
  return serials.map((serial) => `+-o iPhone\n    "USB Serial Number" = "${serial}"\n`).join('');
}

async function selectWith(target: DeviceInfo, usbSerials: readonly string[]) {
  return await withCommandExecutorOverride(
    async (command) => {
      expect(command).toBe('/usr/sbin/ioreg');
      return { stdout: usbRegistry(usbSerials), stderr: '', exitCode: 0 };
    },
    async () => await selectApplePhysicalDeviceRecorder(target),
  );
}

test('an iPhone on a USB cable of this host selects USB capture', async () => {
  await expect(
    selectWith(iphone('00008130-001824261190001C'), ['7423J07', '00008130001824261190001C']),
  ).resolves.toBe('usb-capture');
});

test('an iPhone on no USB cable of this host selects the runner', async () => {
  await expect(
    selectWith(iphone('00008110-000A796C1104801E'), ['00008130001824261190001C']),
  ).resolves.toBe('runner');
});

async function namesakesIn(target: DeviceInfo, inventory: readonly DeviceInfo[]) {
  return await withTestDeviceInventory(
    { local: async () => inventory },
    async () => await inventoryNamesakes(target),
  );
}

test('a cabled and a wireless device with one name are namesakes, and the host Mac is not', async () => {
  const cabled = iphone('00008130-001824261190001C');
  const wireless = iphone('00008110-000A796C1104801E');
  await expect(namesakesIn(cabled, [cabled, wireless, HOST_MAC])).resolves.toEqual([wireless]);
  await expect(namesakesIn(cabled, [cabled, HOST_MAC])).resolves.toEqual([]);
  await expect(namesakesIn(cabled, [wireless])).resolves.toBeUndefined();
});

test('a capture whose name the inventory shows twice is discarded so the runner records', async () => {
  const cabled = iphone('00008130-001824261190001C');
  const wireless = iphone('00008110-000A796C1104801E');
  const terminate = vi.fn(async () => {});
  hostRecorder.startAppleHostRecorder.mockResolvedValue({
    markers: [],
    wait: Promise.resolve({ stdout: '', stderr: '', exitCode: 0 }),
    terminate,
  });
  const started = await withTestDeviceInventory(
    { local: async () => [cabled, wireless] },
    async () =>
      await startAppleUsbCaptureRecording({ env: {}, cwd: '/' }, cabled, '/tmp/usb-capture.mp4'),
  );
  expect(started).toMatchObject({
    status: 'unavailable',
    reason: 'ios_usb_capture_device_name_shared',
  });
  expect(terminate).toHaveBeenCalledOnce();
});

test('a capture whose name only the target has is kept', async () => {
  // Another device than the test above, whose capture closed and so waits out its settle time.
  const cabled = iphone('00008120-000C1D2E3F40001E');
  const process = {
    markers: [],
    wait: new Promise<never>(() => {}),
    terminate: vi.fn(async () => {}),
  };
  hostRecorder.startAppleHostRecorder.mockResolvedValue(process);
  const started = await withTestDeviceInventory(
    { local: async () => [cabled] },
    async () =>
      await startAppleUsbCaptureRecording({ env: {}, cwd: '/' }, cabled, '/tmp/usb-capture.mp4'),
  );
  expect(started).toEqual({ status: 'recording', process });
  expect(process.terminate).not.toHaveBeenCalled();
});

test('a helper that cannot record answers without waiting for the inventory', async () => {
  const cabled = iphone('00008101-000A1B2C3D4E001E');
  const inventory = vi.fn(() => new Promise<never>(() => {}));
  hostRecorder.startAppleHostRecorder.mockRejectedValueOnce(
    new UsbCaptureUnavailable(
      'ios_usb_capture_camera_access_not_authorized',
      'macOS camera access is not authorized',
    ),
  );
  const unavailable = withTestDeviceInventory(
    { local: inventory },
    async () =>
      await startAppleUsbCaptureRecording({ env: {}, cwd: '/' }, cabled, '/tmp/usb-capture.mp4'),
  );
  await expect(unavailable).resolves.toEqual({
    status: 'unavailable',
    reason: 'ios_usb_capture_camera_access_not_authorized',
    message: 'macOS camera access is not authorized',
  });

  const failure = new Error('the capture session refused the device');
  hostRecorder.startAppleHostRecorder.mockRejectedValueOnce(failure);
  await expect(
    withTestDeviceInventory(
      { local: inventory },
      async () =>
        await startAppleUsbCaptureRecording({ env: {}, cwd: '/' }, cabled, '/tmp/usb-capture.mp4'),
    ),
  ).rejects.toBe(failure);
});

test('two capture sources with the device name fall back to the runner without the inventory', async () => {
  const cabled = iphone('00008103-000B2C3D4E5F001E');
  hostRecorder.startAppleHostRecorder.mockImplementationOnce(
    async ({ startError }: { startError: typeof usbCaptureStartError }) => {
      throw startError({
        kind: 'exited',
        result: { stdout: '', stderr: '2 USB capture devices are named iPhone', exitCode: 4 },
      });
    },
  );
  const started = withTestDeviceInventory(
    { local: () => new Promise<never>(() => {}) },
    async () =>
      await startAppleUsbCaptureRecording({ env: {}, cwd: '/' }, cabled, '/tmp/usb-capture.mp4'),
  );
  await expect(started).resolves.toMatchObject({
    status: 'unavailable',
    reason: 'ios_usb_capture_device_name_shared',
  });
});

const SOURCE_A = '5F5AED56-0000-4000-8000-00000000000A';

/** A helper whose stdout carries `stdout`, as the Swift helper prints it before its first frame. */
function helperPrinting(stdout: string) {
  const stream = new PassThrough();
  stream.end(stdout);
  return { child: { pid: 4242, kill: vi.fn(), stdout: stream }, wait: new Promise(() => {}) };
}

/** A recording process whose helper exits only when it is terminated. */
function liveRecording() {
  let exit = () => {};
  const wait = new Promise((resolve) => {
    exit = () => resolve({ stdout: '', stderr: '', exitCode: 0 });
  });
  return { markers: [], wait, terminate: vi.fn(async () => exit()) };
}

/** The next host recorder start launches the helper, which prints `stdout`, then records. */
function recordsPrinting(stdout: string) {
  const process = liveRecording();
  swiftHelper.startSwiftHelper.mockResolvedValueOnce(helperPrinting(stdout));
  hostRecorder.startAppleHostRecorder.mockImplementationOnce(
    async ({ start }: { start: () => Promise<unknown> }) => {
      await start();
      return process;
    },
  );
  return process;
}

/** The next host recorder start launches the helper, which exits 3 before its first frame. */
function findsNoSource() {
  swiftHelper.startSwiftHelper.mockResolvedValueOnce(helperPrinting(''));
  hostRecorder.startAppleHostRecorder.mockImplementationOnce(
    async ({
      start,
      startError,
    }: {
      start: () => Promise<unknown>;
      startError: typeof usbCaptureStartError;
    }) => {
      await start();
      throw startError({
        kind: 'exited',
        result: { stdout: '', stderr: 'no USB capture device appeared', exitCode: 3 },
      });
    },
  );
}

function helperArgs(call: number): readonly string[] {
  return swiftHelper.startSwiftHelper.mock.calls[call]![2] as readonly string[];
}

async function startIn(target: DeviceInfo, inventory: () => Promise<readonly DeviceInfo[]>) {
  return await withTestDeviceInventory(
    { local: inventory },
    async () =>
      await startAppleUsbCaptureRecording({ env: {}, cwd: '/' }, target, '/tmp/usb-capture.mp4'),
  );
}

test('an exact name match learns its source, and the next start opens that source without the inventory', async () => {
  const cabled = iphone('00008130-000000000000A01E');
  const inventory = vi.fn(async () => [cabled]);

  const learning = recordsPrinting(`capture-source-uid ${SOURCE_A}\n`);
  await expect(startIn(cabled, inventory)).resolves.toEqual({
    status: 'recording',
    process: learning,
  });
  expect(helperArgs(0)).not.toContain('--device-uid');
  expect(inventory).toHaveBeenCalledOnce();
  const store = path.join(home, '.agent-device', 'ios-usb-capture-sources');
  const [record] = fs.readdirSync(store);
  expect(fs.statSync(store).mode & 0o777).toBe(0o700);
  expect(fs.statSync(path.join(store, record!)).mode & 0o777).toBe(0o600);

  const known = recordsPrinting(`capture-source-uid ${SOURCE_A}\n`);
  await expect(startIn(cabled, inventory)).resolves.toEqual({
    status: 'recording',
    process: known,
  });
  expect(helperArgs(1)).toEqual(expect.arrayContaining(['--device-uid', SOURCE_A]));
  expect(inventory).toHaveBeenCalledOnce();
});

test('a name match whose helper reports no source keeps the recording and learns nothing', async () => {
  const cabled = iphone('00008130-000000000000A02E');
  const inventory = async () => [cabled];
  const kept = recordsPrinting('');
  await expect(startIn(cabled, inventory)).resolves.toEqual({ status: 'recording', process: kept });

  recordsPrinting('');
  await startIn(cabled, inventory);
  expect(helperArgs(1)).not.toContain('--device-uid');
});

test('a learned source that does not appear keeps its record for the next start', async () => {
  const cabled = iphone('00008130-000000000000A03E');
  const inventory = vi.fn(async () => [cabled]);
  recordsPrinting(`capture-source-uid ${SOURCE_A}\n`);
  await startIn(cabled, inventory);

  findsNoSource();
  await expect(startIn(cabled, inventory)).resolves.toMatchObject({
    status: 'unavailable',
    reason: 'ios_usb_capture_device_not_found',
    message: expect.stringContaining('the learned source is kept'),
  });
  expect(helperArgs(1)).toEqual(expect.arrayContaining(['--device-uid', SOURCE_A]));

  recordsPrinting(`capture-source-uid ${SOURCE_A}\n`);
  await startIn(cabled, inventory);
  expect(helperArgs(2)).toEqual(expect.arrayContaining(['--device-uid', SOURCE_A]));
  expect(inventory).toHaveBeenCalledOnce();
});

test('a known device whose helper matched another source by name keeps its record when the match is not exact', async () => {
  const cabled = iphone('00008130-000000000000A12E');
  const unlearned = iphone('00008110-000000000000A12E');
  recordsPrinting(`capture-source-uid ${SOURCE_A}\n`);
  await startIn(cabled, async () => [cabled]);

  const discarded = recordsPrinting(`capture-source-uid ${SOURCE_B}\n`);
  await expect(startIn(cabled, async () => [cabled, unlearned])).resolves.toMatchObject({
    status: 'unavailable',
    reason: 'ios_usb_capture_device_name_shared',
  });
  expect(discarded.terminate).toHaveBeenCalledOnce();
  expect(storedUids()).toEqual([SOURCE_A]);
});

test('a known device whose helper matched another source by name replaces its record when the match is exact', async () => {
  const cabled = iphone('00008130-000000000000A13E');
  recordsPrinting(`capture-source-uid ${SOURCE_A}\n`);
  await startIn(cabled, async () => [cabled]);

  const replaced = recordsPrinting(`capture-source-uid ${SOURCE_B}\n`);
  await expect(startIn(cabled, async () => [cabled])).resolves.toEqual({
    status: 'recording',
    process: replaced,
  });
  expect(helperArgs(1)).toEqual(expect.arrayContaining(['--device-uid', SOURCE_A]));

  recordsPrinting('');
  await startIn(cabled, async () => [cabled]);
  expect(helperArgs(2)).toEqual(expect.arrayContaining(['--device-uid', SOURCE_B]));
});

/** The capture source `uniqueID` of every record in the store. */
function storedUids(): string[] {
  const store = path.join(home, '.agent-device', 'ios-usb-capture-sources');
  return fs
    .readdirSync(store)
    .map(
      (name) =>
        (JSON.parse(fs.readFileSync(path.join(store, name), 'utf8')) as { captureUid: string })
          .captureUid,
    );
}

test('a name match onto a source another device learned during the start is discarded so the runner records', async () => {
  const learned = iphone('00008130-000000000000A04E');
  const other = iphone('00008110-000000000000A04E');
  recordsPrinting(`capture-source-uid ${SOURCE_A}\n`);
  await startIn(learned, async () => [learned]);
  fs.rmSync(path.join(home, '.agent-device'), { recursive: true });

  // The other phone starts before the learned phone's record exists, so the helper excludes nothing.
  const wrong = liveRecording();
  swiftHelper.startSwiftHelper.mockResolvedValueOnce(
    helperPrinting(`capture-source-uid ${SOURCE_A}\n`),
  );
  hostRecorder.startAppleHostRecorder.mockImplementationOnce(
    async ({ start }: { start: () => Promise<unknown> }) => {
      await start();
      await rememberCaptureSourceUid(learned, SOURCE_A);
      return wrong;
    },
  );
  await expect(startIn(other, async () => [other])).resolves.toMatchObject({
    status: 'unavailable',
    reason: 'ios_usb_capture_source_of_another_device',
  });
  expect(wrong.terminate).toHaveBeenCalledOnce();
  expect(fs.readdirSync(path.join(home, '.agent-device', 'ios-usb-capture-sources'))).toHaveLength(
    1,
  );

  recordsPrinting('');
  await startIn(learned, async () => [learned]);
  expect(helperArgs(2)).toEqual(expect.arrayContaining(['--device-uid', SOURCE_A]));
});

test('a capture source store that cannot be written keeps the recording', async () => {
  const cabled = iphone('00008130-000000000000A05E');
  // A file where the store directory's parent belongs refuses every write.
  fs.writeFileSync(path.join(home, '.agent-device'), '');
  const kept = recordsPrinting(`capture-source-uid ${SOURCE_A}\n`);
  await expect(startIn(cabled, async () => [cabled])).resolves.toEqual({
    status: 'recording',
    process: kept,
  });

  recordsPrinting(`capture-source-uid ${SOURCE_A}\n`);
  await startIn(cabled, async () => [cabled]);
  expect(helperArgs(1)).not.toContain('--device-uid');
});

test('a helper that never reports its source keeps the recording and loses the stdout reader', async () => {
  const cabled = iphone('00008130-000000000000A07E');
  const stdout = new PassThrough();
  const process = liveRecording();
  swiftHelper.startSwiftHelper.mockResolvedValueOnce({
    child: { pid: 4242, kill: vi.fn(), stdout },
    wait: new Promise(() => {}),
  });
  hostRecorder.startAppleHostRecorder.mockImplementationOnce(
    async ({ start }: { start: () => Promise<unknown> }) => {
      await start();
      return process;
    },
  );
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const started = startIn(cabled, async () => [cabled]);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(started).resolves.toEqual({ status: 'recording', process });
  } finally {
    vi.useRealTimers();
  }
  expect(stdout.listenerCount('data')).toBe(0);
  expect(fs.existsSync(path.join(home, '.agent-device', 'ios-usb-capture-sources'))).toBe(false);
});

const SOURCE_B = '8A8B74D1-0000-4000-8000-00000000000B';

test('a device whose namesakes all learned their sources excludes those sources and learns its own', async () => {
  const learned = iphone('00008130-000000000000A08E');
  const added = iphone('00008130-000000000000B08E');
  recordsPrinting(`capture-source-uid ${SOURCE_A}\n`);
  await startIn(learned, async () => [learned]);

  const kept = recordsPrinting(`capture-source-uid ${SOURCE_B}\n`);
  await expect(startIn(added, async () => [learned, added])).resolves.toEqual({
    status: 'recording',
    process: kept,
  });
  expect(helperArgs(1)).toEqual(expect.arrayContaining(['--exclude-device-uid', SOURCE_A]));

  recordsPrinting('');
  await startIn(added, async () => [learned, added]);
  expect(helperArgs(2)).toEqual(expect.arrayContaining(['--device-uid', SOURCE_B]));
});

test('a device with a namesake that learned no source still falls back to the runner', async () => {
  const learned = iphone('00008130-000000000000A09E');
  const added = iphone('00008130-000000000000B09E');
  const unlearned = iphone('00008130-000000000000C09E');
  recordsPrinting(`capture-source-uid ${SOURCE_A}\n`);
  await startIn(learned, async () => [learned]);

  const discarded = recordsPrinting(`capture-source-uid ${SOURCE_B}\n`);
  await expect(startIn(added, async () => [learned, added, unlearned])).resolves.toMatchObject({
    status: 'unavailable',
    reason: 'ios_usb_capture_device_name_shared',
  });
  expect(discarded.terminate).toHaveBeenCalledOnce();
  expect(fs.readdirSync(path.join(home, '.agent-device', 'ios-usb-capture-sources'))).toHaveLength(
    1,
  );
});

test.each([
  ['another user owns', 'owner'],
  ['another user can write', 'mode'],
] as const)(
  'a record that %s is ignored, and the next start learns over it',
  async (_case, exposure) => {
    const cabled = iphone(
      exposure === 'owner' ? '00008130-000000000000A10E' : '00008130-000000000000A11E',
    );
    const inventory = async () => [cabled];
    recordsPrinting(`capture-source-uid ${SOURCE_A}\n`);
    await startIn(cabled, inventory);
    const store = path.join(home, '.agent-device', 'ios-usb-capture-sources');
    const [name] = fs.readdirSync(store);
    const record = path.join(store, name!);
    fs.writeFileSync(record, fs.readFileSync(record, 'utf8').replace(SOURCE_A, SOURCE_B));

    const realFstat = fs.fstatSync;
    if (exposure === 'owner') {
      vi.spyOn(fs, 'fstatSync').mockImplementation(((descriptor: number) => {
        const stats = realFstat(descriptor);
        return Object.assign(Object.create(Object.getPrototypeOf(stats) as object), stats, {
          uid: stats.uid + 1,
        });
      }) as typeof fs.fstatSync);
    } else {
      fs.chmodSync(record, 0o620);
    }
    try {
      recordsPrinting(`capture-source-uid ${SOURCE_A}\n`);
      await startIn(cabled, inventory);
    } finally {
      vi.restoreAllMocks();
    }
    expect(helperArgs(1)).not.toContain('--device-uid');
    expect(fs.readFileSync(record, 'utf8')).toContain(SOURCE_A);
    expect(fs.statSync(record).mode & 0o777).toBe(0o600);
  },
);
