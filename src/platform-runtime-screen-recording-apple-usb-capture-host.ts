import { execFailureDetails } from '@agent-device/host-kit/command';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { ScreenRecordingBackgroundProcess } from '@agent-device/contracts/screen-recording-runtime-host';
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

/** Why the USB screen-capture recorder of a physical iOS device refuses to start. */
const IOS_USB_CAPTURE_REASONS = {
  // No USB screen-capture source with the device name appeared on the host.
  deviceNotFound: { reason: 'ios_usb_capture_device_not_found' },
  // The device name does not name this device alone among the daemon's Apple devices, cabled or
  // wireless, or among the USB screen-capture sources on the host.
  deviceAmbiguous: { reason: 'ios_usb_capture_device_ambiguous' },
  // The capture source opened but sent no frame before the first-frame timeout.
  noFrames: { reason: 'ios_usb_capture_no_frames' },
  // macOS camera access is denied for the app that launched the daemon.
  permissionDenied: { reason: 'ios_usb_capture_permission_denied' },
  // Another USB capture recording on this Mac, of any user, held the start lock for the whole lock timeout.
  startBusy: { reason: 'ios_usb_capture_start_busy' },
  // This user cannot use the file at the start lock path, which every user on this Mac shares.
  startLockUnusable: { reason: 'ios_usb_capture_start_lock_unusable' },
} as const satisfies ReasonTable<'record'>;

const AMBIGUOUS_DEVICE_HINT =
  'USB capture finds the device only by its name. Give each Apple device a unique name in Settings > General > About > Name, then retry record start.';

const EXIT_REASONS: Readonly<
  Record<number, Readonly<{ reason: string; message: string; hint: string; retriable: boolean }>>
> = {
  3: {
    reason: IOS_USB_CAPTURE_REASONS.deviceNotFound.reason,
    message: 'No USB screen-capture source for this device appeared on the host',
    hint: 'Connect the device to this Mac with a USB cable, unlock it, and trust this computer. Right after pairing, the capture source can take up to a minute to appear; then retry record start.',
    retriable: true,
  },
  4: {
    reason: IOS_USB_CAPTURE_REASONS.deviceAmbiguous.reason,
    message: 'More than one connected device exposes a USB screen-capture source with this name',
    hint: AMBIGUOUS_DEVICE_HINT,
    retriable: false,
  },
  5: {
    reason: IOS_USB_CAPTURE_REASONS.noFrames.reason,
    message: 'The USB screen-capture source sent no frame',
    hint: 'Wake and unlock the device; it sends no frames while its screen is off. Set Auto-Lock to Never on a device that stays connected.',
    retriable: true,
  },
  6: {
    reason: IOS_USB_CAPTURE_REASONS.permissionDenied.reason,
    message: 'macOS camera access is denied, so the USB screen-capture source cannot be opened',
    hint: 'Allow camera access for the app that runs agent-device in System Settings > Privacy & Security > Camera, restart the daemon, and retry.',
    retriable: false,
  },
  9: {
    reason: IOS_USB_CAPTURE_REASONS.startBusy.reason,
    message: 'Another USB screen-capture recording did not finish starting in time',
    hint: 'USB screen-capture recordings start one at a time on this Mac, for every daemon and every user, and each holds the start lock until its first frame. Retry record start after the other recording has started or failed.',
    retriable: true,
  },
  11: {
    reason: IOS_USB_CAPTURE_REASONS.startLockUnusable.reason,
    message: 'This user cannot use the USB screen-capture start lock file',
    hint: `Every user on this Mac shares the start lock ${START_LOCK_PATH}, and the file there is a link or not a regular file, or another account owns it and does not let this user read it. Ask that account or an administrator to remove the file, then retry record start.`,
    retriable: false,
  },
};

export async function startAppleUsbCaptureRecording(
  host: HostEnvironment,
  device: DeviceInfo,
  outputPath: string,
  signal?: AbortSignal,
): Promise<ScreenRecordingBackgroundProcess> {
  await assertDeviceNameIsUnique(device);
  const executablePath = await compileUsbCaptureHelper(host, signal);
  const { startSwiftHelper } = await import('@agent-device/host-swift/swift-cache');
  return await startAppleHostRecorder(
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
}

/**
 * A capture source carries only the device name, so the name must name this device and no other Apple device
 * this daemon can see, cabled or wireless. The helper checks again among the capture sources on the cable.
 */
async function assertDeviceNameIsUnique(device: DeviceInfo): Promise<void> {
  const { listLocalDeviceInventory } =
    await import('@agent-device/device-selection/device-inventory-context');
  const named = (await listLocalDeviceInventory({ platform: 'apple', kind: 'device' })).filter(
    (candidate) => candidate.appleOs !== 'macos' && candidate.name === device.name,
  );
  if (named.length === 1 && named[0]?.id === device.id) return;
  throw new AppError(
    'COMMAND_FAILED',
    `USB capture needs the name ${device.name} to name only this device among the Apple devices of this daemon, and it names ${named.length}`,
    {
      reason: IOS_USB_CAPTURE_REASONS.deviceAmbiguous.reason,
      retriable: false,
      hint: AMBIGUOUS_DEVICE_HINT,
      deviceName: device.name,
      matchingDeviceIds: named.map((candidate) => candidate.id),
    },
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

/** Maps a helper that exited before its first frame to the reason its exit code names. */
export function usbCaptureStartError(outcome: AppleHostRecorderExit): Error {
  if (outcome.kind === 'failed') {
    return outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
  }
  const { result } = outcome;
  const known = result.exitCode === null ? undefined : EXIT_REASONS[result.exitCode];
  if (known) {
    return new AppError(
      'COMMAND_FAILED',
      known.message,
      execFailureDetails(result, {
        reason: known.reason,
        retriable: known.retriable,
        hint: known.hint,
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
