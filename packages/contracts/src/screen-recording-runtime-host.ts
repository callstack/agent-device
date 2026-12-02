import type { DeviceInfo } from '@agent-device/kernel/device';
import type { AppError, ReasonTable } from '@agent-device/kernel/errors';
import type { RecordingExportQuality } from './recording-export-quality.ts';
import type {
  HostCommandResult,
  ManagedProcessIdentity,
  ManagedProcessOwnership,
  OwnedProcessRecordWriter,
} from './platform-runtime-host.ts';
import type { RecordingGestureEvent } from './screen-recording-runtime.ts';

/** A long-lived native recorder process. It deliberately carries no request scope. */
export type ScreenRecordingBackgroundProcess = Readonly<{
  markers?: readonly ManagedProcessIdentity[];
  wait: Promise<HostCommandResult>;
  terminate(): Promise<void>;
}>;

/** Closed Apple runner requests used by the recording facet. */
export type AppleScreenRecordingRunnerRequest =
  | Readonly<{
      kind: 'start';
      appBundleId: string;
      outputPath: string;
      fps?: number;
    }>
  | Readonly<{
      kind: 'stop';
      appBundleId?: string;
      runnerSessionId: string;
      runnerAuthority: 'local-lease' | 'scoped-provider';
    }>
  /**
   * Removes the runner's recording file at exactly `remotePath`, through whichever runner session now
   * serves the device under `runnerAuthority`, and only in `runnerContainer`. A record that names no
   * container is never sent a removal. A missing runner session or an acknowledged stop proves
   * nothing about the file.
   */
  | Readonly<{
      kind: 'retire';
      remotePath: string;
      runnerContainer?: string;
      runnerAuthority: 'local-lease' | 'scoped-provider';
    }>;

export type AppleScreenRecordingRunnerResult = Readonly<{
  recorderStartUptimeMs?: number;
  runnerSessionId?: string;
  runnerAuthority?: 'local-lease' | 'scoped-provider';
  remotePath?: string;
  /** The app container the runner writes its recordings in, as a start reports it. */
  runnerContainer?: string;
  /** What a `retire` request established about the file. */
  retirement?: AppleRunnerRecordingRetirement;
}>;

/**
 * What a request to remove the runner's recording file established. `removed` and `absent` are the
 * runner's own answer for the recording's container. `container-unproven`: the record names no
 * container, so no removal was sent. `other-container`: the runner now on this device serves another
 * app container than the one the record names, so it removed nothing. `ownership-lost`: the runner
 * authority the recording was written under no longer serves this device, so no removal was sent.
 * `runner-update-required`: the runner, or the provider transport that hosts
 * it, has no removal operation.
 */
export type AppleRunnerRecordingRetirement =
  | 'removed'
  | 'absent'
  | 'container-unproven'
  | 'other-container'
  | 'ownership-lost'
  | 'runner-update-required';

export type AppleScreenRecordingAvailability =
  | Readonly<{ available: true }>
  | Readonly<{ available: false; hint: string }>;

/**
 * Which recorder captures a physical iOS device: the XCTest runner on the device, or the host's USB
 * screen-capture source for a device connected by cable.
 */
export type ApplePhysicalDeviceRecorder = 'runner' | 'usb-capture';

/**
 * Why USB screen capture of a physical iOS device ended before its first frame. The runner then
 * records instead, and the recording result names the reason.
 */
export const IOS_USB_CAPTURE_FALLBACK_REASONS = {
  // Neither the USB screen-capture source learned for the device nor another source with the device name appeared on the host.
  deviceNotFound: { reason: 'ios_usb_capture_device_not_found' },
  // The capture source opened but sent no frame before the first-frame timeout.
  noFrames: { reason: 'ios_usb_capture_no_frames' },
  // macOS camera access is not authorized for the app that launched the daemon. Nothing prompts for it.
  cameraAccessNotAuthorized: { reason: 'ios_usb_capture_camera_access_not_authorized' },
  // Another USB capture recording on this Mac, of any user, held the start lock for the whole lock timeout.
  startBusy: { reason: 'ios_usb_capture_start_busy' },
  // No capture source is learned for the device, and the device name is not unique among the unlearned: another Apple device in the daemon's inventory, cabled or wireless, with no learned source, or another USB capture source on this Mac not learned for another device, has it, or the inventory could not be read.
  deviceNameShared: { reason: 'ios_usb_capture_device_name_shared' },
  // Another Apple device learned the capture source that matched the device name while this start ran.
  sourceOfAnotherDevice: { reason: 'ios_usb_capture_source_of_another_device' },
} as const satisfies ReasonTable<'record'>;

export type IosUsbCaptureFallbackReason =
  (typeof IOS_USB_CAPTURE_FALLBACK_REASONS)[keyof typeof IOS_USB_CAPTURE_FALLBACK_REASONS]['reason'];

/** A USB capture start: recording once its first frame is written, or unavailable before that. */
export type IosUsbCaptureStart =
  | Readonly<{ status: 'recording'; process: ScreenRecordingBackgroundProcess }>
  | Readonly<{ status: 'unavailable'; reason: IosUsbCaptureFallbackReason; message: string }>;

export type AppleScreenRecordingClockAnchor = Readonly<{
  wallClockAtMs: number;
  uptimeMs: number;
}>;

export type AppleScreenRecordingHost = Readonly<{
  availability(device: DeviceInfo): Promise<AppleScreenRecordingAvailability>;
  runRunner(
    device: DeviceInfo,
    request: AppleScreenRecordingRunnerRequest,
    signal?: AbortSignal,
  ): Promise<AppleScreenRecordingRunnerResult>;
  startSimulator(
    device: DeviceInfo,
    outputPath: string,
    signal?: AbortSignal,
  ): Promise<ScreenRecordingBackgroundProcess>;
  physicalDeviceRecorder(device: DeviceInfo): Promise<ApplePhysicalDeviceRecorder>;
  startUsbCapture(
    device: DeviceInfo,
    outputPath: string,
    signal?: AbortSignal,
  ): Promise<IosUsbCaptureStart>;
  inspectProcess(marker: ManagedProcessIdentity): Promise<ManagedProcessOwnership>;
  terminateProcess(
    marker: ManagedProcessIdentity,
  ): Promise<'terminated' | 'already-missing' | 'ownership-lost'>;
  inspectRunner(
    device: DeviceInfo,
    runnerSessionId: string,
    runnerAuthority: 'local-lease' | 'scoped-provider',
  ): Promise<ManagedProcessOwnership>;
  retrieveRunnerRecording(
    device: DeviceInfo,
    remotePath: string,
    outputPath: string,
    signal?: AbortSignal,
  ): Promise<void>;
  captureClockAnchor(
    device: DeviceInfo,
    appBundleId: string,
    signal?: AbortSignal,
    requestId?: string,
  ): Promise<AppleScreenRecordingClockAnchor | undefined>;
  isRunnerBundleId(bundleId: string): Promise<boolean>;
}>;

/** Scoped Android transport; callers cannot issue arbitrary adb commands. */
export type AndroidScreenRecordingManifestReadOutcome =
  | Readonly<{ status: 'missing' }>
  | Readonly<{ status: 'read'; contents: string }>
  | Readonly<{ status: 'unavailable'; message: string }>;

export type AndroidScreenRecordingProcessIdentity = Readonly<{
  pid: string;
  remotePath: string;
  startTime: string;
}>;

/**
 * Which recorders write a path that no committed identity names, and whether the scan can prove that
 * list is the whole story. `conclusive` means every candidate process was read; an unreadable one
 * clears neither, so only a conclusive scan with no writers proves the path is free.
 */
export type AndroidScreenRecordingWriterSearch = Readonly<{
  writers: readonly AndroidScreenRecordingProcessIdentity[];
  conclusive: boolean;
}>;

/**
 * `ownership-lost`: the pid is present, yet the identity readable there names something else — a
 * reassigned pid, or an exited task whose command line is already gone. `foreign-writer`: the pid
 * runs `screenrecord` on the recorded remote path but started at a different time, so a recorder
 * that is not ours is writing that artifact. `uncertain` reads nothing conclusive.
 */
export type AndroidScreenRecordingProcessOwnership =
  | 'missing'
  | 'owned-alive'
  | 'ownership-lost'
  | 'foreign-writer'
  | 'uncertain';

/**
 * Whether an observation proves that the process named by the inspected identity is gone. Both
 * `ownership-lost` and `foreign-writer` are proof rather than doubt: the recorded process can no
 * longer write its artifact.
 */
export function provesAndroidScreenRecordTermination(
  ownership: AndroidScreenRecordingProcessOwnership,
): boolean {
  switch (ownership) {
    case 'missing':
    case 'ownership-lost':
    case 'foreign-writer':
      return true;
    case 'owned-alive':
    case 'uncertain':
      return false;
  }
}

/**
 * Whether an observation proves that nothing writes the recorded remote path any more, which is
 * what removing the artifact requires. A recorder proven gone is not proof of that: a
 * `foreign-writer` has claimed the same path.
 */
export function provesAndroidScreenRecordPathUnclaimed(
  ownership: AndroidScreenRecordingProcessOwnership,
): boolean {
  switch (ownership) {
    case 'missing':
    case 'ownership-lost':
      return true;
    case 'foreign-writer':
    case 'owned-alive':
    case 'uncertain':
      return false;
  }
}

export type AndroidScreenRecordingStopOutcome =
  | 'stopped'
  | 'already-missing'
  | 'ownership-lost'
  | 'uncertain';

/**
 * Every `details.reason` the Android screen recording host publishes. A recorder that exits before
 * it produces frames is the device refusing the recording, not a lost request, so the refusal names
 * itself here rather than as an untyped `UNKNOWN`.
 */
export const ANDROID_SCREEN_RECORDING_REASONS = {
  // Android `screenrecord` exited before it began writing; its startup output says why.
  startupFailed: { reason: 'android_screenrecord_startup_failed' },
} as const satisfies ReasonTable<'record'>;

export type AndroidScreenRecordingTransport = Readonly<{
  mode: 'local' | 'transport-composed';
  start(
    input: Readonly<{ remotePath: string; quality?: RecordingExportQuality }>,
    signal?: AbortSignal,
  ): Promise<Readonly<{ process: AndroidScreenRecordingProcessIdentity }>>;
  /**
   * Reads back the recorder's bounded startup capture, removing it, and reports a
   * {@link ANDROID_SCREEN_RECORDING_REASONS.startupFailed} refusal when it holds a message. A
   * recorder still starting may have written nothing yet, so an empty capture is not a refusal and
   * answers `undefined`. The launch keeps the capture until readiness settles the chunk.
   */
  readStartupFailure(remotePath: string, signal?: AbortSignal): Promise<AppError | undefined>;
  /** Drops the startup capture of a launch whose recording is confirmed, or already reported. */
  discardStartupCapture(remotePath: string, signal?: AbortSignal): Promise<void>;
  inspect(
    process: AndroidScreenRecordingProcessIdentity,
    signal?: AbortSignal,
  ): Promise<AndroidScreenRecordingProcessOwnership>;
  stop(
    process: AndroidScreenRecordingProcessIdentity,
    options?: Readonly<{ force?: boolean }>,
    signal?: AbortSignal,
  ): Promise<AndroidScreenRecordingStopOutcome>;
  exists(remotePath: string, signal?: AbortSignal): Promise<boolean | 'uncertain'>;
  size(remotePath: string, signal?: AbortSignal): Promise<number | undefined | 'uncertain'>;
  probeRunningWriters(
    remotePath: string,
    signal?: AbortSignal,
  ): Promise<AndroidScreenRecordingWriterSearch>;
  pullPlayable(
    input: Readonly<{ remotePath: string; outputPath: string }>,
    signal?: AbortSignal,
  ): Promise<HostCommandResult & Readonly<{ playable: boolean }>>;
  remove(remotePath: string, signal?: AbortSignal): Promise<boolean>;
  manifestPathFor(remotePath: string): string;
  readManifest(
    manifestPath: string,
    signal?: AbortSignal,
  ): Promise<AndroidScreenRecordingManifestReadOutcome>;
  writeManifest(
    input: Readonly<{ manifestPath: string; contents: string }>,
    signal?: AbortSignal,
  ): Promise<void>;
  removeManifest(manifestPath: string, signal?: AbortSignal): Promise<boolean>;
  /**
   * When the current boot began, a host-clock bound never later than the real instant, and the
   * kernel's id for that boot, read together in one shell of that boot; `unobserved` until the boot
   * completed and its storage is readable. Recovery reads a boot that began after a recorder was seen
   * running as proof that recorder is gone (ADR 0040).
   */
  observeBootTimeMs(signal?: AbortSignal): Promise<AndroidBootObservation>;
}>;

export type AndroidBootObservation =
  | Readonly<{ observed: true; bootedAtMs: number; bootId: string }>
  | Readonly<{ observed: false; reason: 'unobserved' }>;

export type AndroidScreenRecordingHost = Readonly<{
  resolve(device: DeviceInfo): Promise<AndroidScreenRecordingTransport>;
}>;

export type WebScreenRecordingTransport = Readonly<{
  start(outputPath: string, signal?: AbortSignal): Promise<void>;
  stop(signal?: AbortSignal): Promise<void>;
}>;

export type WebScreenRecordingHost = Readonly<{
  resolve(device: DeviceInfo): Promise<WebScreenRecordingTransport | undefined>;
}>;

/** Closed post-processing authority for stable/playable validation, telemetry, and overlays. */
export type ScreenRecordingFinalizer = Readonly<{
  /**
   * The container sniff a stop runs on its collected copy before it checkpoints that copy (ADR 0024
   * 2.3): `ftyp` and `moov` for MP4, the EBML segment for WebM. It spawns no validator; `complete`
   * still gives the export the full playability verdict. A file that fails is refused with the same
   * retriable unplayable error `complete` uses.
   */
  sniff(input: Readonly<{ outputPath: string }>): Promise<void>;
  complete(
    input: Readonly<{
      outputPath: string;
      showTouches: boolean;
      gestureEvents: readonly RecordingGestureEvent[];
      exportQuality?: RecordingExportQuality;
      /** The touch overlay renders at no more frames a second than this. */
      fps?: number;
      targetLabel: string;
    }>,
    signal?: AbortSignal,
  ): Promise<Readonly<{ telemetryPath?: string; warning?: string; overlayWarning?: string }>>;
}>;

/** Destructive output preparation occurs only after package-owned semantic validation. */
export type ScreenRecordingOutputHost = Readonly<{
  prepare(outputPath: string): Promise<void>;
  /**
   * Copies one recording file to another host path, replacing whatever sits at `to` (ADR 0024 2.3).
   * A stop collects the recorder's file this way and writes the export from the collected copy, so
   * the recorder keeps its own file until an export exists. A missing source is an error rather than
   * a step to skip: a recording that is not there is something the stop has to say out loud.
   */
  copy(input: Readonly<{ from: string; to: string }>): Promise<void>;
  /**
   * Removes one recording file and answers whether it is gone. It never throws: only the host can see
   * the path, so a refused removal is reported as `present` for the caller to disclose or ignore.
   */
  remove(filePath: string): Promise<'removed' | 'present'>;
}>;

/** Focused host authorities consumed only by package-owned screen-recording mechanics. */
export type ScreenRecordingRuntimeHost = Readonly<{
  apple: AppleScreenRecordingHost;
  android: AndroidScreenRecordingHost;
  web: WebScreenRecordingHost;
  outputs: ScreenRecordingOutputHost;
  finalize: ScreenRecordingFinalizer;
  ownedProcesses: OwnedProcessRecordWriter;
}>;
