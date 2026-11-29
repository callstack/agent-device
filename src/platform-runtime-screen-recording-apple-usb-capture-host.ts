import fs from 'node:fs';
import { execFailureDetails } from '@agent-device/host-kit/command';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import {
  IOS_USB_CAPTURE_FALLBACK_REASONS,
  type ApplePhysicalDeviceRecorder,
  type IosUsbCaptureFallbackReason,
  type IosUsbCaptureStart,
} from '@agent-device/contracts/screen-recording-runtime-host';
import {
  startAppleHostRecorder,
  type AppleHostRecorderExit,
} from './platform-runtime-screen-recording-apple-host-recorder.ts';

const LABEL = 'iOS USB screen capture';
const DEVICE_TIMEOUT_MS = 10_000;
const FIRST_FRAME_TIMEOUT_MS = 10_000;
// One fixed path for every user of the Mac, not os.tmpdir(), which macOS gives each user apart. The
// directory is root-owned and sticky, so no other user can replace a lock file this user created.
const START_LOCK_PATH = '/private/tmp/agent-device-ios-usb-capture-start.lock';
// A helper holds the start lock for at most its own device and first-frame timeouts plus the time to
// open the device.
const START_LOCK_TIMEOUT_MS = DEVICE_TIMEOUT_MS + FIRST_FRAME_TIMEOUT_MS + 5_000;
// The helper reports its own lock, device and first-frame timeouts; this only bounds a helper that hangs.
const READY_TIMEOUT_MS = START_LOCK_TIMEOUT_MS + DEVICE_TIMEOUT_MS + FIRST_FRAME_TIMEOUT_MS + 5_000;
const COMPILE_TIMEOUT_MS = 180_000;
const IOREG_TIMEOUT_MS = 5_000;
// After a capture session closes, the device leaves screen-capture mode. A helper that starts within
// about 4 s of the close never sees the capture source come back in its own process, and exits 3
// after its device timeout. One that starts 5 s or more after the close finds it. In either case the
// first frame arrives about 10 s after the close, so this wait costs a back-to-back start nothing.
const SETTLE_AFTER_CLOSE_MS = 5_000;
// When the last USB capture recording of each device in this daemon ended.
const captureClosedAt = new Map<string, number>();

/** Why the USB screen-capture recorder of a physical iOS device fails to start. */
const IOS_USB_CAPTURE_REASONS = {
  // More than one USB screen-capture source on the host has the device name.
  deviceAmbiguous: { reason: 'ios_usb_capture_device_ambiguous' },
  // This user cannot use the file at the start lock path, which every user on this Mac shares.
  startLockUnusable: { reason: 'ios_usb_capture_start_lock_unusable' },
} as const satisfies ReasonTable<'record'>;

type ExitMeaning = Readonly<{ message: string }> &
  (
    | Readonly<{ fallbackReason: IosUsbCaptureFallbackReason }>
    | Readonly<{ reason: string; hint: string; retriable: boolean }>
  );

const EXIT_MEANINGS: Readonly<Record<number, ExitMeaning>> = {
  3: {
    fallbackReason: IOS_USB_CAPTURE_FALLBACK_REASONS.deviceNotFound.reason,
    message: 'No USB screen-capture source for this device appeared on the host',
  },
  4: {
    reason: IOS_USB_CAPTURE_REASONS.deviceAmbiguous.reason,
    message: 'More than one connected device exposes a USB screen-capture source with this name',
    hint: 'USB capture finds the device only by its name. Give each Apple device a unique name in Settings > General > About > Name, then retry record start.',
    retriable: false,
  },
  5: {
    fallbackReason: IOS_USB_CAPTURE_FALLBACK_REASONS.noFrames.reason,
    message: 'The USB screen-capture source sent no frame',
  },
  6: {
    fallbackReason: IOS_USB_CAPTURE_FALLBACK_REASONS.cameraAccessNotAuthorized.reason,
    message:
      'macOS camera access is not authorized, so the USB screen-capture source cannot be opened',
  },
  9: {
    fallbackReason: IOS_USB_CAPTURE_FALLBACK_REASONS.startBusy.reason,
    message: 'Another USB screen-capture recording did not finish starting in time',
  },
  11: {
    reason: IOS_USB_CAPTURE_REASONS.startLockUnusable.reason,
    message: 'This user cannot use the USB screen-capture start lock file',
    hint: `Every user on this Mac shares the start lock ${START_LOCK_PATH}, and the file there is a link or not a regular file, or another account owns it and does not let this user read it. Ask that account or an administrator to remove the file, then retry record start.`,
    retriable: false,
  },
};

/**
 * Starts the helper and answers once it wrote its first frame. A helper that ends before its first frame
 * for a reason the runner recorder does not share answers `unavailable`, so the runner can record instead.
 *
 * A capture source carries only the device name, so the recording is kept only when no other Apple
 * device in the daemon's inventory, cabled or wireless, has that name. The inventory read takes about
 * 2 s, so it runs while the helper starts, and only a helper that recorded waits for it. A capture of
 * a shared name is discarded before it is returned, and the runner records instead.
 */
export async function startAppleUsbCaptureRecording(
  host: HostEnvironment,
  device: DeviceInfo,
  outputPath: string,
  signal?: AbortSignal,
): Promise<IosUsbCaptureStart> {
  const nameIsUnique = deviceNameIsUnique(device);
  // The helper outcome decides what is awaited next, so a failed read must not surface as unhandled.
  nameIsUnique.catch(() => undefined);
  // A helper that failed or could not record answers at once: only a recording needs the name check.
  const started = await startUsbCaptureHelper(host, device, outputPath, signal);
  if (started.status === 'unavailable') return started;
  // An inventory that cannot be read proves no name unique.
  if (await nameIsUnique.catch(() => false)) return started;
  await started.process.terminate();
  await started.process.wait.catch(() => undefined);
  fs.rmSync(outputPath, { force: true });
  return nameShared(device);
}

function nameShared(device: DeviceInfo): IosUsbCaptureStart {
  return {
    status: 'unavailable',
    reason: IOS_USB_CAPTURE_FALLBACK_REASONS.deviceNameShared.reason,
    message: `Another Apple device of this daemon is also named ${device.name}`,
  };
}

/** Whether `device` is the only Apple device in the daemon's inventory, cabled or wireless, with its name. */
export async function deviceNameIsUnique(device: DeviceInfo): Promise<boolean> {
  const { listLocalDeviceInventory } =
    await import('@agent-device/device-selection/device-inventory-context');
  const named = (await listLocalDeviceInventory({ platform: 'apple', kind: 'device' })).filter(
    (candidate) => candidate.appleOs !== 'macos' && candidate.name === device.name,
  );
  return named.length === 1 && named[0]?.id === device.id;
}

async function startUsbCaptureHelper(
  host: HostEnvironment,
  device: DeviceInfo,
  outputPath: string,
  signal?: AbortSignal,
): Promise<IosUsbCaptureStart> {
  const executablePath = await compileUsbCaptureHelper(host, signal);
  const { startSwiftHelper } = await import('@agent-device/host-swift/swift-cache');
  await waitForCaptureToSettle(device, signal);
  try {
    const process = await startAppleHostRecorder(
      {
        label: LABEL,
        readyTimeoutMs: READY_TIMEOUT_MS,
        start: () =>
          startSwiftHelper(
            host,
            executablePath,
            [
              '--device-name',
              device.name,
              '--output',
              outputPath,
              '--start-lock-path',
              START_LOCK_PATH,
              '--device-timeout-ms',
              String(DEVICE_TIMEOUT_MS),
              '--first-frame-timeout-ms',
              String(FIRST_FRAME_TIMEOUT_MS),
              '--start-lock-timeout-ms',
              String(START_LOCK_TIMEOUT_MS),
            ],
            { allowFailure: true },
          ),
        startError: usbCaptureStartError,
      },
      outputPath,
      signal,
    );
    const closed = () => captureClosedAt.set(device.id, Date.now());
    process.wait.then(closed, closed);
    return { status: 'recording', process };
  } catch (error) {
    if (error instanceof UsbCaptureUnavailable) {
      return { status: 'unavailable', reason: error.reason, message: error.message };
    }
    throw error;
  }
}

async function waitForCaptureToSettle(device: DeviceInfo, signal?: AbortSignal): Promise<void> {
  const closedAt = captureClosedAt.get(device.id);
  if (closedAt === undefined) return;
  const remainingMs = closedAt + SETTLE_AFTER_CLOSE_MS - Date.now();
  if (remainingMs <= 0) return;
  const { setTimeout: delay } = await import('node:timers/promises');
  await delay(remainingMs, undefined, signal === undefined ? {} : { signal });
}

/** A helper exit before the first frame that the runner recorder can record past. */
export class UsbCaptureUnavailable extends Error {
  readonly reason: IosUsbCaptureFallbackReason;

  constructor(reason: IosUsbCaptureFallbackReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

/**
 * Selects USB capture for a physical iPhone or iPad only when this host owns both recording
 * transports and the device is on a USB cable of this host. No check opens CoreMediaIO, so a device
 * on Wi-Fi keeps the runner recorder without waiting for a capture source.
 */
export async function selectApplePhysicalDeviceRecorder(
  device: DeviceInfo,
): Promise<ApplePhysicalDeviceRecorder> {
  if (device.kind !== 'device') return 'runner';
  if (device.appleOs !== 'ios' && device.appleOs !== 'ipados') return 'runner';
  if (!(await recordingTransportsAreLocal())) return 'runner';
  return (await isOnUsbCable(device)) ? 'usb-capture' : 'runner';
}

/**
 * Reads the USB devices in the IORegistry. An iPhone or iPad gives its UDID without dashes as its USB
 * serial number. The CoreDevice transport type is not used: it names the transport of the CoreDevice
 * tunnel, which moves to the network for about two seconds each time a USB capture session closes.
 */
async function isOnUsbCable(device: DeviceInfo): Promise<boolean> {
  const { runCmd } = await import('@agent-device/host-kit/command');
  let result;
  try {
    result = await runCmd(
      '/usr/sbin/ioreg',
      ['-p', 'IOUSB', '-l', '-w0', '-r', '-c', 'IOUSBHostDevice'],
      {
        allowFailure: true,
        timeoutMs: IOREG_TIMEOUT_MS,
      },
    );
  } catch {
    // A registry that cannot be read shows no cable.
    return false;
  }
  if (result.exitCode !== 0) return false;
  const serial = device.id.replaceAll('-', '').toUpperCase();
  return result.stdout.toUpperCase().includes(`"USB SERIAL NUMBER" = "${serial}"`);
}

/** USB capture replaces the runner recorder, so both recording transports must be this host's own. */
async function recordingTransportsAreLocal(): Promise<boolean> {
  const [
    { resolveAppleSimulatorScreenRecordingTransport },
    { resolveAppleRunnerScreenRecordingTransport },
  ] = await Promise.all([
    import('./platform-runtime-screen-recording-apple-transport.ts'),
    import('./platform-runtime-screen-recording-apple-runner-transport.ts'),
  ]);
  return (
    resolveAppleSimulatorScreenRecordingTransport().mode === 'local' &&
    resolveAppleRunnerScreenRecordingTransport().authority === 'local-lease'
  );
}

async function compileUsbCaptureHelper(
  host: HostEnvironment,
  signal?: AbortSignal,
): Promise<string> {
  const [{ compileSwiftSources }, { IOS_USB_CAPTURE_SOURCES }] = await Promise.all([
    import('@agent-device/host-swift/swift-cache'),
    import('@agent-device/host-swift/recording-swift-sources'),
  ]);
  return await compileSwiftSources({
    host,
    cacheName: 'ios-usb-capture',
    sources: IOS_USB_CAPTURE_SOURCES,
    timeoutMs: COMPILE_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  });
}

/** Maps a helper that exited before its first frame to what its exit code means. */
export function usbCaptureStartError(outcome: AppleHostRecorderExit): Error {
  if (outcome.kind === 'failed') {
    return outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
  }
  const { result } = outcome;
  const meaning = result.exitCode === null ? undefined : EXIT_MEANINGS[result.exitCode];
  if (meaning && 'fallbackReason' in meaning) {
    return new UsbCaptureUnavailable(meaning.fallbackReason, meaning.message);
  }
  if (meaning) {
    return new AppError(
      'COMMAND_FAILED',
      meaning.message,
      execFailureDetails(result, {
        reason: meaning.reason,
        retriable: meaning.retriable,
        hint: meaning.hint,
      }),
    );
  }
  const stderr = result.stderr.trim();
  return new AppError(
    'COMMAND_FAILED',
    `${LABEL} exited with code ${result.exitCode}${stderr ? `: ${stderr}` : ''}`,
    execFailureDetails(result),
  );
}
