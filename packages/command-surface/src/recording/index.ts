import type { RecordOptions } from '@agent-device/contracts/client';
import {
  RETIRED_SCREENSHOT_MAX_SIZE,
  validateNoRetiredScreenshotMaxSize,
} from '@agent-device/contracts/capture';
import {
  RECORDING_EXPORT_QUALITIES,
  RECORDING_SCOPE_VALUES,
} from '@agent-device/contracts/recording';
import { AppError } from '@agent-device/kernel/errors';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import type { FlagKey } from '@agent-device/command-registry/flag-types';
import { commonInputFromFlags, direct, optionalString } from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import {
  booleanField,
  enumField,
  integerField,
  requiredField,
  retiredField,
  stringField,
} from '../command-input.ts';
import { defineCommandFacet, defineCommandFamilyFromFacets } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

const RECORD_COMMAND_NAME = 'record';
const TRACE_COMMAND_NAME = 'trace';
const RECORDING_ACTION_VALUES = ['start', 'stop', 'mark'] as const;
const TRACE_ACTION_VALUES = ['start', 'stop'] as const;

const recordCommandDescription =
  'Start, stop, or stamp a named step marker into a screen recording for the active app session or, where supported, the selected device, or build a contact-sheet PNG from a recording already exported. Long Android recordings can return multiple video artifacts; HarmonyOS supports whole-screen recording on physical devices.';
const traceCommandDescription =
  'Start or stop trace-log capture and return the resulting artifact when capture ends. Without a path, start writes a timestamped trace log named after the session in the sessions directory of the daemon state; a path on stop moves the finished trace there.';

const RECORD_STOP_HIDE_TOUCHES_CLI_DETAIL =
  'record stop --hide-touches skips the touch overlay for that recording, whatever record start asked for, so a caller that learns only at stop whether it keeps the video pays for the overlay only on the ones it keeps. The export is the raw video plus its gesture telemetry, and showTouches in the result still reports what record start asked for. It has no effect on a recording started with --hide-touches, or on one recovered after a daemon restart.';

// `record stop` prints the artifact path, which callers capture into a variable.
const recordCommandOptions = { parseableOutput: true } as const;
export const recordCommandMetadata = defineFieldCommandMetadata(
  RECORD_COMMAND_NAME,
  recordCommandDescription,
  {
    action: requiredField(enumField(RECORDING_ACTION_VALUES)),
    path: stringField(),
    label: stringField(
      'record mark: step marker label recorded with elapsed timestamp (tMs) in gesture-telemetry.json.',
    ),
    fps: integerField(),
    maxSize: retiredField(RETIRED_SCREENSHOT_MAX_SIZE.migration.record),
    quality: enumField(RECORDING_EXPORT_QUALITIES),
    hideTouches: booleanField(),
    recordingScope: enumField(RECORDING_SCOPE_VALUES),
  },
  recordCommandOptions,
);

export const traceCommandMetadata = defineFieldCommandMetadata(
  TRACE_COMMAND_NAME,
  traceCommandDescription,
  {
    action: requiredField(enumField(TRACE_ACTION_VALUES)),
    path: stringField(),
  },
);

/**
 * Which `record` action reads which option.
 *
 * A new option has to name the action that reads it. That is what keeps one shared list from letting
 * `record start --out take.mp4` look like it recorded to that path, and `record contact-sheet
 * clip.mp4 --fps 30` look like frame sampling was configured. The parser is handed this table as
 * `flagsByAction` and refuses an option the action cannot read.
 */
const RECORD_FLAGS_BY_ACTION: Readonly<Record<string, readonly FlagKey[]>> = {
  start: ['recordingScope', 'fps', 'quality', 'hideTouches'],
  // `record stop` takes a session and a target, and decides only whether its export gets the overlay.
  stop: ['hideTouches'],
  mark: [],
  'contact-sheet': ['out'],
};

const RECORD_CLI_FLAGS: readonly FlagKey[] = [
  ...new Set(Object.values(RECORD_FLAGS_BY_ACTION).flat()),
];

const recordCliSchema = {
  usageOverride:
    'record start [path] [--scope <app|device|system>] [--fps <n>] [--quality <medium|high>] [--hide-touches] | record stop [path] [--hide-touches] | record mark <label...> | record contact-sheet <video.mp4> [--out <sheet.png>]',
  usageFlags: [],
  listUsageOverride:
    'record start [path] | record stop [path] | record mark <label...> | record contact-sheet <video>',
  positionalArgs: ['start|stop|mark|contact-sheet', 'path|label?'],
  allowsExtraPositionals: true,
  allowedFlags: RECORD_CLI_FLAGS,
  flagsByAction: RECORD_FLAGS_BY_ACTION,
} as const satisfies CommandSchemaOverride;

const traceCliSchema = {
  usageOverride: 'trace start [path] | trace stop [path]',
  listUsageOverride: 'trace start [path] | trace stop [path]',
  positionalArgs: ['start|stop', 'path?'],
} as const satisfies CommandSchemaOverride;

export const recordCliReader: CliReader = (positionals, flags) => {
  const action = readRecordAction(positionals[0]);
  if (action === 'mark') {
    const label = positionals.slice(1).join(' ').trim();
    if (!label) throw new AppError('INVALID_ARGS', 'record mark requires a non-empty label');
    return { ...commonInputFromFlags(flags), action, label };
  }
  if (positionals.length > 2) {
    throw new AppError(
      'INVALID_ARGS',
      `record ${action} accepts at most 1 path argument, received ${positionals.length - 1}`,
    );
  }
  return {
    ...commonInputFromFlags(flags),
    action,
    path: positionals[1],
    fps: flags.fps,
    quality: flags.quality as RecordOptions['quality'],
    hideTouches: flags.hideTouches,
    recordingScope: flags.recordingScope,
  };
};

export const traceCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  action: readTraceAction(positionals[0]),
  path: positionals[1],
});

const recordDirectWriter = direct(RECORD_COMMAND_NAME, (input) =>
  recordingPositionals(input as RecordOptions),
);

export const recordDaemonWriter: DaemonWriter = (input) => {
  validateNoRetiredScreenshotMaxSize('record', input);
  return recordDirectWriter(input);
};

export const traceDaemonWriter: DaemonWriter = direct(TRACE_COMMAND_NAME, (input) =>
  recordingPositionals(input as RecordOptions),
);

export const recordCommandFacet = defineCommandFacet({
  name: RECORD_COMMAND_NAME,
  effect: 'write',
  text: {
    summary: 'Start, stop, or mark a screen recording',
    searchHint: 'mp4',
    cliDetail: [
      'MP4 verification setup starts in the background before recording output preparation, without delaying capture. If setup exceeds the stop budget, details.reason is video_validator_compile_timeout (retriable); run record stop again while setup continues. Hosts without xcrun keep container-only MP4 completion. Other compilation failures, or an unavailable validator executable or AVFoundation during verification, return video_validator_unavailable. A Swift helper cache that is not private to this user returns swift_cache_untrusted. When details.ancestor is the configured cache root or a directory above it that the group or other users can write, remove that write access (chmod g-w,o-w) from that directory. When it is v3 or a directory inside it (bin, home or module-cache), do not chmod it: that clears the refusal but keeps whatever was written while it was open. Set AGENT_DEVICE_SWIFT_CACHE_DIR to a new directory only you can write, or remove that directory yourself; agent-device never deletes it. When details.exposure is untrusted_developer_dir, the DEVELOPER_DIR selection is refused; it is checked only when a Swift helper compiles, and a cached helper is reused without checking it: restart the daemon with DEVELOPER_DIR unset, or set DEVELOPER_DIR to an empty value for one local command to select the system default, or point it at an Xcode Contents/Developer directory, given as an absolute path, that root or you own along with every directory above it. Repair the reported failure and retry record stop; a failed compile is retried on the next start or stop. The default --scope app requires an active app session from open <app>; use --scope device/system to explicitly request whole-screen recording where the selected backend supports it. Android record start publishes a durable device manifest, recordings longer than the 180s adb screenrecord limit are returned as multiple MP4 chunks while the daemon stays alive, and daemon-restart recovery uses only manifest-owned chunks. When the device encoder refuses the native screen size, record start retries once at a reduced size (same aspect ratio, longer side at most 1280) and succeeds if that recorder starts. A startup refusal that remains returns COMMAND_FAILED with reason android_screenrecord_startup_failed, and details.stderr carries the message the native recorder printed. That message is the verdict of the device, so report it to the device manufacturer; agent-device has no alternative Android recording backend. Android screenrecord encodes a frame only when the screen changes, so a clip can end at the last frame the recorder encoded instead of at record stop; durationMs is host wall clock from record start until the export finished, and capturedDurationMs reports the video timeline when it can be measured, with a warning naming how much of the window that video covers. An Android manifest left by an unreachable recording is retired on the next start once its recorders are proven gone; one still owned refuses with non-retriable DEVICE_IN_USE and reason native_recovery_evidence_open naming the session to run record stop for, and a recorder that is still writing an artifact refuses with DEVICE_IN_USE and reason native_recording_artifact_claimed, which clears itself once that recorder ends at the 180s limit. HarmonyOS supports whole-screen recording on physical devices only: use --scope device/system; --fps, --quality, and --hide-touches are unsupported. If a HarmonyOS export goes missing or becomes unreadable while cleanup is pending, retry record stop in the same session to recover it from the device. If stop reports manual-recovery-required, recover the recording before retrying. Use --quality to choose medium or high export quality on supported backends. The touch overlay renders at most 30 frames a second, or at --fps when lower; a lower --fps makes record stop faster on a long recording, and an overlay export that runs past its budget returns the raw video with an overlayWarning. A watchOS simulator records the same way an iOS simulator does: the host runs simctl recordVideo, so the watch needs no runner recorder and the export keeps the resolution of the watch. An iOS simulator host recording lock returns non-retriable DEVICE_IN_USE with reason apple_simulator_recording_busy. Stop the recording in its owning session; if a dead recorder left the host locked, ask the host operator to restart the CoreSimulator stream service. A physical iPhone or iPad on a USB cable of this Mac records the USB screen-capture source of the device near 60 fps when both recording transports belong to this host; otherwise it records runner screenshots (help physical-device). A USB capture recording learns the capture source of a device when every other device with its name has a learned source and the store in ~/.agent-device can be written, and later recordings of that device open that source while it has the device name, and otherwise match by name; only a newer exact match replaces what was learned. When USB capture cannot record, before its first frame, the runner records instead and recorderFallbackReason names why: ios_usb_capture_camera_access_not_authorized (agent-device never asks for camera access), ios_usb_capture_device_name_shared (no capture source is learned for the device, and another Apple device in the inventory of the daemon, cabled or wireless, that has no learned source, or another USB capture source on this Mac that is not learned for another device, has the name, or the inventory could not be read), ios_usb_capture_source_of_another_device (no capture source is learned for the device, and another device learned the capture source that matched its name while it started), ios_usb_capture_device_not_found (neither the source learned for the device nor a source with the device name appeared; the learned source is kept), ios_usb_capture_no_frames (screen asleep or locked), or ios_usb_capture_start_busy (another USB capture recording on this Mac, of any user, held the host-wide start lock). USB capture fails the start with ios_usb_capture_start_lock_unusable (another account owns the start lock file and does not let this user read it). On any backend, record start first settles the open recording records on its device that it would refuse on and whose session this daemon no longer holds: it finishes each one as its own record stop would, so the export lands at the output path of that recording and a later record stop in that session returns it, and runs the exact-owner recovery a daemon restart runs, which discards what that recording left, only for a record that cannot finish. A record it cannot confirm cleaned, or one whose session is still held, refuses the start with reason cleanup-unconfirmed and names that session: stop or close it, then retry. A record that another device left under the same session name is never settled from this device: the start refuses and names that device, so stop it in that session or record under another session name. A record stop that cannot produce its export keeps what a retry reads back — on Android the device-side artifact and the native manifest — leaves the recording manifest of that session open, and returns its own error, so retry record stop in that session; while this daemon holds that session, only closing it disposes them, and once it does not, the next record start on that device settles them as described above. When an Android device reboot ended a recording that never left a video, record stop can succeed without one: the device must answer for a new boot with the recorder gone, the recording must be a single chunk whose file is empty, absent, or without a video container, and nothing may have been exported. A stop while this daemon still holds the recording proves that itself; after the daemon lost it, a stop proves it only while the file is still on the device. It then returns reason boot-ended, recorder confirmed, artifactStatus unavailable, no artifacts, and a warning, and a repeated record stop returns the same result while that record stays the current one of its session. After the daemon lost the recording, a stop that finds the file already absent is refused with reason transport-not-reattachable and keeps the recording; follow the hint in that error. When the hint says nothing more can be recovered, close the old session if this daemon still holds it, then run record start --scope device on that device from a different session: that discards the recording, and a later record stop in the old session returns boot-ended when the discard proved the loss. Daemon-start and claim recovery settle it the same way. Otherwise, including on the same boot or for a chunked recording, a failed stop keeps the recording for a retry. If recovery is canceled before it confirms the recording ended, rerun the command if you still need it. Every stopped recording also reports what became of its recorder and of the file that recorder writes to: recorder is confirmed, or lost when the session holding it died, and nativePathDisposition is retirable while that file still owes a removal or retired once its removal was verified. Both are optional disclosures, not failures; ADR 0024 declares further states (unconfirmed, pending) for the steps that gain those probes, and no stop reports them yet. record contact-sheet <video.mp4> [--out <sheet.png>] is a local report over a file you already exported: it decodes frames out of that MP4 and writes one PNG holding the cells where the screen visibly changed, each labeled with its elapsed time on the clip timeline. It needs no session and no device, rebuilds any past recording, and works for every backend that exports MP4; a WebM recording is refused with reason contact_sheet_container_unsupported. The sample grid is bounded and spread across the whole clip, so it reports coverage rather than a review: a flash that opens and closes entirely between two sample times is not in the sheet, which is why the result also reports how many times it sampled and how many frames came back. Frame decoding is Apple AVFoundation tooling, so the command runs only on macOS hosts and refuses elsewhere with reason contact_sheet_unsupported_host.',
      RECORD_STOP_HIDE_TOUCHES_CLI_DETAIL,
      'record mark <label...> stamps a named step marker with the elapsed recording timestamp (tMs) into the active recording so record stop writes it under markers in the sibling gesture-telemetry.json.',
      'With a remote daemon, record stop ./out/demo.mp4 downloads the video there and any gesture telemetry to ./out/demo.gesture-telemetry.json. Without a path on stop, the client saves the files in the working directory and warns.',
    ].join(' '),
  },
  metadata: recordCommandMetadata,
  run: (client, input) => client.recording.record(input as RecordOptions),
  cliSchema: recordCliSchema,
  cliReader: recordCliReader,
  daemonWriter: recordDaemonWriter,
});

export const traceCommandFacet = defineCommandFacet({
  name: TRACE_COMMAND_NAME,
  effect: 'write',
  text: {
    summary: 'Start or stop trace capture',
    searchHint: 'tracing profile',
  },
  metadata: traceCommandMetadata,
  run: (client, input) => client.recording.trace(input),
  cliSchema: traceCliSchema,
  cliReader: traceCliReader,
  daemonWriter: traceDaemonWriter,
});

export const recordingCommandFamily = defineCommandFamilyFromFacets({
  name: 'recording',
  commands: [recordCommandFacet, traceCommandFacet],
});

function recordingPositionals(input: RecordOptions): string[] {
  if (input.action === 'mark') return [input.action, ...optionalString(input.label)];
  return [input.action, ...optionalString(input.path)];
}

function readRecordAction(value: string | undefined): 'start' | 'stop' | 'mark' {
  if (value === 'start' || value === 'stop' || value === 'mark') return value;
  throw new AppError('INVALID_ARGS', `${RECORD_COMMAND_NAME} requires start|stop|mark`);
}

function readTraceAction(value: string | undefined): 'start' | 'stop' {
  if (value === 'start' || value === 'stop') return value;
  throw new AppError('INVALID_ARGS', `${TRACE_COMMAND_NAME} requires start|stop`);
}
