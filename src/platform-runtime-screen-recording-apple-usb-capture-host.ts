import fs from 'node:fs';
import type { Readable } from 'node:stream';
import { execFailureDetails, type ExecBackgroundResult } from '@agent-device/host-kit/command';
import { settleWithin } from '@agent-device/host-kit/settle-within';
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
import {
  captureSourceDeviceKey,
  forgetCaptureSourceUid,
  isCaptureSourceUid,
  recallCaptureSourceUid,
  recallOtherDeviceSources,
  rememberCaptureSourceUid,
} from './platform-runtime-screen-recording-apple-usb-capture-sources.ts';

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
// The helper prints the source it opened before its capture session starts, so the line is on stdout
// long before the first frame makes the recording ready. This only bounds a line that never comes.
const SOURCE_UID_REPORT_TIMEOUT_MS = 1_000;
const SOURCE_UID_LINE = /^capture-source-uid (.+)$/;
const MAX_STDOUT_SCAN_CHARS = 4_096;
// After a capture session closes, the device leaves screen-capture mode. A helper that starts within
// about 4 s of the close never sees the capture source come back in its own process, and exits 3
// after its device timeout. One that starts 5 s or more after the close finds it. In either case the
// first frame arrives about 10 s after the close, so this wait costs a back-to-back start nothing.
const SETTLE_AFTER_CLOSE_MS = 5_000;
// When the last USB capture recording of each device in this daemon ended.
const captureClosedAt = new Map<string, number>();

/** Why the USB screen-capture recorder of a physical iOS device fails to start without a runner fallback. */
const IOS_USB_CAPTURE_REASONS = {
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
    fallbackReason: IOS_USB_CAPTURE_FALLBACK_REASONS.deviceNameShared.reason,
    message: 'More than one USB screen-capture source on the host has the device name',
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
 * A capture source carries only the device name and a `uniqueID` that macOS assigns once per device
 * per Mac. A device whose source was learned before opens that source by its `uniqueID`, whatever its
 * name, and the inventory is not read. A recorded source that does not appear is forgotten, and the
 * runner records this start.
 *
 * Any other device matches its source by name, among the sources not learned for another device. The
 * recording is kept only when every other Apple device in the daemon's inventory, cabled or wireless,
 * with that name has a learned source: the one unlearned source with the name is then this device's.
 * The inventory read takes about 2 s, so it runs while the helper starts, and only a helper that
 * recorded waits for it. A kept name match learns the `uniqueID` of its source, unless another device
 * learned that source meanwhile: then the capture is discarded, and the runner records instead.
 */
export async function startAppleUsbCaptureRecording(
  host: HostEnvironment,
  device: DeviceInfo,
  outputPath: string,
  signal?: AbortSignal,
): Promise<IosUsbCaptureStart> {
  const recordedUid = await recallCaptureSourceUid(device);
  if (recordedUid !== undefined) {
    return await startRecordedSource(host, device, outputPath, recordedUid, signal);
  }
  const otherSources = await recallOtherDeviceSources(device);
  // An inventory that cannot be read proves no match exact.
  const nameIsUnique = inventoryNamesakes(device)
    .then(async (namesakes) => {
      if (namesakes === undefined) return false;
      const keys = await Promise.all(namesakes.map(captureSourceDeviceKey));
      return keys.every((key) => otherSources.has(key));
    })
    .catch(() => false);
  const helperReport: { reader?: SourceUidReport } = {};
  // A helper that failed or could not record answers at once: only a recording needs the name check.
  const started = await startUsbCaptureHelper(
    host,
    device,
    outputPath,
    { kind: 'name', excludedUids: [...new Set(otherSources.values())] },
    signal,
    (helper) => {
      helperReport.reader = readReportedSourceUid(helper.child.stdout);
    },
  );
  // The reader holds listeners on the helper's stdout until it is stopped.
  const reader = helperReport.reader;
  if (started.status === 'unavailable') {
    reader?.stop();
    return started;
  }
  if (!(await nameIsUnique)) {
    reader?.stop();
    return await discardCapture(started, outputPath, {
      reason: IOS_USB_CAPTURE_FALLBACK_REASONS.deviceNameShared.reason,
      message: `Another Apple device of this daemon with no learned USB screen-capture source is also named ${device.name}, or the device inventory could not be read`,
    });
  }
  const report = await settleWithin(
    () => reader?.uid ?? Promise.resolve(undefined),
    SOURCE_UID_REPORT_TIMEOUT_MS,
  );
  reader?.stop();
  // A helper that reported no source keeps its recording and teaches nothing.
  if (report.kind === 'deadline' || report.value === undefined) return started;
  const uid = report.value;
  const learnedElsewhere = await recallOtherDeviceSources(device);
  if ([...learnedElsewhere.values()].includes(uid)) {
    return await discardCapture(started, outputPath, {
      reason: IOS_USB_CAPTURE_FALLBACK_REASONS.sourceOfAnotherDevice.reason,
      message: `The USB screen-capture source named ${device.name} is learned for another Apple device`,
    });
  }
  await rememberCaptureSourceUid(device, uid);
  return started;
}

async function startRecordedSource(
  host: HostEnvironment,
  device: DeviceInfo,
  outputPath: string,
  uid: string,
  signal?: AbortSignal,
): Promise<IosUsbCaptureStart> {
  const started = await startUsbCaptureHelper(
    host,
    device,
    outputPath,
    { kind: 'uid', uid },
    signal,
  );
  if (
    started.status !== 'unavailable' ||
    started.reason !== IOS_USB_CAPTURE_FALLBACK_REASONS.deviceNotFound.reason
  ) {
    return started;
  }
  const forgotten = await forgetCaptureSourceUid(device, uid);
  return {
    ...started,
    message: forgotten
      ? 'The USB screen-capture source recorded for this device did not appear, so the record is forgotten; the next start matches the source by the device name'
      : 'The USB screen-capture source recorded for this device did not appear, and its record could not be removed',
  };
}

async function discardCapture(
  started: Extract<IosUsbCaptureStart, { status: 'recording' }>,
  outputPath: string,
  fallback: Readonly<{ reason: IosUsbCaptureFallbackReason; message: string }>,
): Promise<IosUsbCaptureStart> {
  await started.process.terminate();
  await started.process.wait.catch(() => undefined);
  fs.rmSync(outputPath, { force: true });
  return { status: 'unavailable', ...fallback };
}

/** A reader of the helper's `capture-source-uid` line. `stop` removes its stdout listeners. */
type SourceUidReport = Readonly<{ uid: Promise<string | undefined>; stop(): void }>;

/**
 * The `uniqueID` in the helper's `capture-source-uid` line, or `undefined` when its stdout ends first,
 * names no valid ID, or the reader is stopped. Only the start of stdout is scanned.
 */
function readReportedSourceUid(stdout: Readable | null): SourceUidReport {
  if (!stdout) return { uid: Promise.resolve(undefined), stop: () => {} };
  let stop = () => {};
  const uid = new Promise<string | undefined>((resolve) => {
    let pending = '';
    let scanned = 0;
    const finish = (found: string | undefined) => {
      stdout.off('data', onData);
      stdout.off('end', onEnd);
      stdout.off('close', onEnd);
      resolve(found);
    };
    stop = () => finish(undefined);
    const onEnd = () => finish(undefined);
    const onData = (chunk: string | Buffer) => {
      const text = String(chunk);
      scanned += text.length;
      const lines = (pending + text).split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const reported = SOURCE_UID_LINE.exec(line)?.[1];
        if (reported !== undefined) {
          return finish(isCaptureSourceUid(reported) ? reported : undefined);
        }
      }
      if (scanned > MAX_STDOUT_SCAN_CHARS) finish(undefined);
    };
    stdout.on('data', onData);
    stdout.once('end', onEnd);
    stdout.once('close', onEnd);
  });
  return { uid, stop };
}

/**
 * The other Apple devices in the daemon's inventory, cabled or wireless, with the name of `device`, or
 * `undefined` when the inventory does not hold `device` under that name.
 */
export async function inventoryNamesakes(
  device: DeviceInfo,
): Promise<readonly DeviceInfo[] | undefined> {
  const { listLocalDeviceInventory } =
    await import('@agent-device/device-selection/device-inventory-context');
  const named = (await listLocalDeviceInventory({ platform: 'apple', kind: 'device' })).filter(
    (candidate) => candidate.appleOs !== 'macos' && candidate.name === device.name,
  );
  if (!named.some((candidate) => candidate.id === device.id)) return undefined;
  return named.filter((candidate) => candidate.id !== device.id);
}

/**
 * How the helper picks the capture source: by the device name among the sources not excluded, or by
 * a recorded `uniqueID`.
 */
type SourceMatch =
  | Readonly<{ kind: 'name'; excludedUids: readonly string[] }>
  | Readonly<{ kind: 'uid'; uid: string }>;

async function startUsbCaptureHelper(
  host: HostEnvironment,
  device: DeviceInfo,
  outputPath: string,
  match: SourceMatch,
  signal?: AbortSignal,
  onHelperStarted?: (helper: ExecBackgroundResult) => void,
): Promise<IosUsbCaptureStart> {
  const [{ compileSwiftSources, startSwiftHelper }, { IOS_USB_CAPTURE_SOURCES }] =
    await Promise.all([
      import('@agent-device/host-swift/swift-cache'),
      import('@agent-device/host-swift/recording-swift-sources'),
    ]);
  const executablePath = await compileSwiftSources({
    host,
    cacheName: 'ios-usb-capture',
    sources: IOS_USB_CAPTURE_SOURCES,
    timeoutMs: COMPILE_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  });
  await waitForCaptureToSettle(device, signal);
  try {
    const process = await startAppleHostRecorder(
      {
        label: LABEL,
        readyTimeoutMs: READY_TIMEOUT_MS,
        start: async () => {
          const helper = await startSwiftHelper(
            host,
            executablePath,
            [
              '--device-name',
              device.name,
              ...(match.kind === 'uid'
                ? ['--device-uid', match.uid]
                : match.excludedUids.flatMap((uid) => ['--exclude-device-uid', uid])),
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
          );
          onHelperStarted?.(helper);
          return helper;
        },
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
