import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import {
  execFailureDetails,
  isCommandTimeoutError,
  type ExecResult,
} from '@agent-device/host-kit/command';
import type {
  IosDeveloperDiskImageState,
  IosDeveloperModeState,
  IosDeviceReadiness,
  IosDeviceReadinessRemedies,
} from '@agent-device/apple-runner';
import { IOS_DEVICECTL_MIN_TIMEOUT_SECONDS } from './config.ts';
import {
  IOS_DEVICE_DEVELOPER_DISK_IMAGE_HINT,
  IOS_DEVICE_DEVELOPER_MODE_OFF_HINT,
  IOS_DEVICECTL_DEFAULT_HINT,
  resolveIosDevicectlHint,
  runIosDevicectl,
  runIosDevicectlJsonRequest,
} from './devicectl.ts';
/** Why a radio change refuses before it reaches the iPhone Settings surface. */
const IOS_RADIO_CONNECTION_REASONS = {
  // CoreDevice did not report a wired USB connection, so changing radios is refused to avoid losing control.
  wiredConnectionRequired: {
    reason: 'ios-wired-connection-required',
    commands: ['settings'],
  },
} as const satisfies ReasonTable<'settings'>;

import {
  IOS_DEVICE_READY_COMMAND_TIMEOUT_BUFFER_MS,
  IOS_DEVICE_READY_TIMEOUT_MS,
  isCoreDeviceReachable,
} from './physical-device-constants.ts';

const IOS_RUNNER_DEVICE_INFO_TIMEOUT_MS = 10_000;
const IOS_DEVICE_LOCK_STATE_TIMEOUT_MS = 5_000;
const IOS_COPY_TRANSPORT_PROBE_TIMEOUT_MS = 5_000;

export async function launchCoreDeviceApp(
  device: DeviceInfo,
  bundleId: string,
  options: { payloadUrl?: string; launchArgs?: string[] } = {},
): Promise<void> {
  const args = ['device', 'process', 'launch', '--device', device.id];
  if (options.payloadUrl) {
    // `devicectl` treats everything after the bundle ID as app argv, so
    // `--payload-url` must precede it to be honored as a launch option.
    args.push('--payload-url', options.payloadUrl);
  }
  args.push(bundleId);
  if (options.launchArgs && options.launchArgs.length > 0) {
    // `devicectl` uses Swift ArgumentParser; preserve app-owned leading dashes.
    args.push('--', ...options.launchArgs);
  }
  await runIosDevicectl(args, { action: 'launch iOS app', deviceId: device.id });
}

export async function ensureCoreDeviceReady(
  device: DeviceInfo,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const probe = await runCoreDeviceDetails(
      device.id,
      IOS_DEVICE_READY_TIMEOUT_MS,
      IOS_DEVICE_READY_COMMAND_TIMEOUT_BUFFER_MS,
      signal,
    );
    if (probe.status === 'unreadable') {
      throw new AppError('COMMAND_FAILED', 'iOS device readiness probe failed', {
        kind: 'probe_inconclusive',
        deviceId: device.id,
        stdout: probe.result.stdout,
        stderr: probe.result.stderr,
        hint: 'CoreDevice returned success but readiness JSON output was missing or invalid. Retry; if it persists restart Xcode and the iOS device.',
      });
    }
    if (probe.status === 'reported') {
      const tunnelState = probe.details.tunnelState?.toLowerCase();
      if (tunnelState === 'connecting') {
        throw new AppError('COMMAND_FAILED', 'iOS device is not ready for automation', {
          kind: 'not_ready',
          deviceId: device.id,
          tunnelState,
          hint: 'Device tunnel is still connecting. Keep the device unlocked and connected by cable until it is fully available in Xcode Devices, then retry.',
        });
      }
      if (!isCoreDeviceReachable(tunnelState)) {
        throw new AppError('COMMAND_FAILED', 'iOS device is not ready for automation', {
          kind: 'not_ready',
          deviceId: device.id,
          tunnelState,
          hint: 'CoreDevice cannot reach the device. Connect it by cable or to the same network as this Mac, unlock it, and wait until Xcode Devices lists it as available, then retry.',
        });
      }
      return;
    }
    throw new AppError(
      'COMMAND_FAILED',
      'iOS device is not ready for automation',
      execFailureDetails(probe.result, {
        kind: 'not_ready',
        deviceId: device.id,
        tunnelState: probe.details.tunnelState,
        hint: resolveIosReadyHint(probe.result.stdout, probe.result.stderr),
      }),
    );
  } catch (error) {
    throw normalizeCoreDeviceReadyError(device.id, error);
  }
}

function normalizeCoreDeviceReadyError(deviceId: string, error: unknown): AppError {
  if (!(error instanceof AppError) || error.code !== 'COMMAND_FAILED') {
    return buildUnexpectedCoreDeviceReadyError(deviceId, error);
  }
  const kind = typeof error.details?.kind === 'string' ? error.details.kind : '';
  if (kind === 'not_ready') return error;
  return normalizeCoreDeviceProbeError(deviceId, error);
}

function normalizeCoreDeviceProbeError(deviceId: string, error: AppError): AppError {
  const details = (error.details ?? {}) as {
    stdout?: string;
    stderr?: string;
    timeoutMs?: number;
  };
  const stdout = String(details.stdout ?? '');
  const stderr = String(details.stderr ?? '');
  const timeoutMs = Number(details.timeoutMs ?? IOS_DEVICE_READY_TIMEOUT_MS);
  const timeoutHint = `CoreDevice did not respond within ${timeoutMs}ms. Keep the device unlocked and trusted, then retry; if it persists restart Xcode and the iOS device.`;
  return new AppError(
    'COMMAND_FAILED',
    'iOS device readiness probe failed',
    {
      deviceId,
      cause: error.message,
      timeoutMs,
      stdout,
      stderr,
      hint: stdout || stderr ? resolveIosReadyHint(stdout, stderr) : timeoutHint,
    },
    error,
  );
}

function buildUnexpectedCoreDeviceReadyError(deviceId: string, error: unknown): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'iOS device readiness probe failed',
    {
      deviceId,
      hint: 'Reconnect the device, keep it unlocked, and retry.',
    },
    error instanceof Error ? error : undefined,
  );
}

export async function resolveCoreDeviceTunnelIp(
  device: DeviceInfo,
  timeoutBudgetMs?: number,
): Promise<string | null> {
  const details = await readIosDeviceDetails(
    device,
    timeoutBudgetMs ?? IOS_RUNNER_DEVICE_INFO_TIMEOUT_MS,
  );
  return details?.tunnelIp ?? null;
}

/** A radio change can disconnect a wireless control session before it can read the result. */
export async function requireWiredIosConnection(
  device: DeviceInfo,
  signal?: AbortSignal,
): Promise<void> {
  if (device.iosPhysicalDeviceBackend === 'xctest') {
    // Kept lazy: the shared runtime reasons module is outside this file's eager closure.
    const { PLATFORM_RUNTIME_REASONS } = await import('@agent-device/contracts/platform-runtime');
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'The iPhone must be connected through Xcode (CoreDevice) to change its radios.',
      {
        reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceBackend.reason,
        deviceId: device.id,
      },
    );
  }
  const details = await readIosDeviceDetails(device, IOS_RUNNER_DEVICE_INFO_TIMEOUT_MS, signal);
  signal?.throwIfAborted();
  if (details?.transportType !== 'wired') {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'Changing iPhone radios requires a USB connection.',
      {
        reason: IOS_RADIO_CONNECTION_REASONS.wiredConnectionRequired.reason,
        deviceId: device.id,
        transportType: details?.transportType ?? 'unknown',
      },
    );
  }
}

/**
 * The device's own report, or `null` when CoreDevice could not answer it. Callers that need a
 * verdict out of these fields read it here rather than re-running the tool: this is the one place
 * that spells the command out, and an unreadable device stays unreadable instead of becoming an
 * assumption about what is wrong with it (#2683).
 */
export async function readIosDeviceDetails(
  device: DeviceInfo,
  timeoutBudgetMs = IOS_RUNNER_DEVICE_INFO_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<IosDeviceDetails | null> {
  if (!(timeoutBudgetMs > 0)) return null;
  const timeoutMs = Math.max(1, Math.min(IOS_RUNNER_DEVICE_INFO_TIMEOUT_MS, timeoutBudgetMs));
  try {
    const probe = await runCoreDeviceDetails(device.id, timeoutMs, 0, signal);
    if (probe.status !== 'reported') return null;
    if (probe.details.outcome && probe.details.outcome !== 'success') return null;
    return probe.details;
  } catch {
    return null;
  }
}

/**
 * `reported` when the command succeeded with a readable payload, `unreadable` when it succeeded
 * without one, and `failed` when it exited non-zero, carrying whatever its failure payload reported.
 */
type CoreDeviceDetailsProbe =
  | { status: 'reported'; details: IosDeviceDetails }
  | { status: 'unreadable'; result: ExecResult }
  | { status: 'failed'; result: ExecResult; details: IosDeviceDetails };

async function runCoreDeviceDetails(
  deviceId: string,
  timeoutMs: number,
  commandTimeoutBufferMs = 0,
  signal?: AbortSignal,
): Promise<CoreDeviceDetailsProbe> {
  // devicectl rejects sub-minimum values; shorter budgets use the host deadline alone.
  const timeoutSeconds = Math.max(IOS_DEVICECTL_MIN_TIMEOUT_SECONDS, Math.ceil(timeoutMs / 1000));
  const outcome = await runIosDevicectlJsonRequest({
    jsonPrefix: 'agent-device-coredevice-info',
    args: [
      'devicectl',
      'device',
      'info',
      'details',
      '--device',
      deviceId,
      '--timeout',
      String(timeoutSeconds),
    ],
    signal,
    timeoutMs: timeoutMs + commandTimeoutBufferMs,
  });
  if (outcome.ok) {
    return { status: 'reported', details: parseIosDeviceDetailsPayload(outcome.payload) };
  }
  if (outcome.reason === 'unreadable-json') return { status: 'unreadable', result: outcome.result };
  return {
    status: 'failed',
    result: outcome.result,
    details: parseIosDeviceDetailsPayload(outcome.payload),
  };
}

/**
 * What one `devicectl device info details` payload reports (#2683). Every field is the tool's own
 * value, copied rather than interpreted: whether Developer Mode is on, and whether the device
 * exposes developer disk image services, are two separate answers the device gives, and a reader
 * that turns them into a verdict has to be able to see that one arrived and the other did not.
 */
export type IosDeviceDetails = {
  outcome?: string;
  transportType?: string;
  tunnelState?: string;
  tunnelIp?: string;
  /** `deviceProperties.developerModeStatus`, spelled as CoreDevice spells it. */
  developerModeStatus?: string;
  /** `deviceProperties.ddiServicesAvailable`, which is what the device says about its developer disk image. */
  developerDiskImageServicesAvailable?: boolean;
  /** `deviceProperties.bootState`, which says whether the device was awake enough to answer at all. */
  bootState?: string;
};

/**
 * What one payload reports, whichever of the two shapes CoreDevice used. Fields arrive either on
 * `result` or nested under `result.device`, and that is a fact about the payload rather than about
 * any field, so the shapes are collapsed into one pair of sections before anything is read: a parser
 * that prefers the direct value per field has to spell the fallback out every time it grows a field,
 * which is how a new state ends up read from only one of the two shapes (#2683).
 */
/** The payload\'s two sections, after the shape difference between releases is resolved. */
type ReportedSections = {
  connectionProperties?: Record<string, unknown>;
  deviceProperties?: Record<string, unknown>;
};

function readReportedSections(result: object): ReportedSections {
  const source = result as {
    device?: unknown;
    connectionProperties?: unknown;
    deviceProperties?: unknown;
  };
  const nested = asRecord(source.device);
  return {
    connectionProperties: mergeReportedSections(
      asRecord(source.connectionProperties),
      asRecord(nested?.connectionProperties),
    ),
    deviceProperties: mergeReportedSections(
      asRecord(source.deviceProperties),
      asRecord(nested?.deviceProperties),
    ),
  };
}

/** Direct wins wherever it spelled a value; the nested section fills the fields it left blank. */
function mergeReportedSections(
  direct: Record<string, unknown> | undefined,
  nested: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!direct) return nested;
  if (!nested) return direct;
  const merged: Record<string, unknown> = { ...nested };
  for (const [key, value] of Object.entries(direct)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

export function parseIosDeviceDetailsPayload(payload: unknown): IosDeviceDetails {
  const result = asRecord((payload as { result?: unknown } | undefined)?.result);
  if (!result) return {};
  const { connectionProperties, deviceProperties } = readReportedSections(result);
  return {
    ...withValue(
      'outcome',
      readNonEmptyString((payload as { info?: { outcome?: unknown } })?.info?.outcome),
    ),
    ...withValue('tunnelState', readNonEmptyString(connectionProperties?.tunnelState)),
    ...withValue('transportType', readNonEmptyString(connectionProperties?.transportType)),
    ...withValue('tunnelIp', readNonEmptyString(connectionProperties?.tunnelIPAddress)),
    ...withValue('developerModeStatus', readNonEmptyString(deviceProperties?.developerModeStatus)),
    ...withValue(
      'developerDiskImageServicesAvailable',
      readBoolean(deviceProperties?.ddiServicesAvailable),
    ),
    ...withValue('bootState', readNonEmptyString(deviceProperties?.bootState)),
  };
}

/**
 * Reports a field only when the payload carried it. An absent state has to stay absent so the reader
 * can tell that the device said nothing from the device saying no.
 */
function withValue<K extends keyof IosDeviceDetails>(
  key: K,
  value: IosDeviceDetails[K],
): Pick<IosDeviceDetails, K> {
  return value === undefined
    ? ({} as Pick<IosDeviceDetails, K>)
    : ({ [key]: value } as Pick<IosDeviceDetails, K>);
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

const IOS_DEVICE_READINESS_TIMEOUT_MS = 10_000;

const IOS_DEVICE_READINESS_REMEDIES: IosDeviceReadinessRemedies = {
  developerModeOff: IOS_DEVICE_DEVELOPER_MODE_OFF_HINT,
  developerDiskImageUnavailable: IOS_DEVICE_DEVELOPER_DISK_IMAGE_HINT,
};

/**
 * What a device whose report could not be read needs: a way to read it, and no diagnosis. No fact
 * means no claim, so this shape never names a cause (#2683).
 */
const IOS_DEVICE_READINESS_UNREADABLE_HINT =
  'Read the device state directly with `xcrun devicectl device info details --device <id> --json-output -`, keeping the device unlocked and connected by cable, then retry.';

/**
 * The developer disk image services are only answerable while the device is running and reachable.
 * With the tunnel down or the phone asleep, `ddiServicesAvailable: false` says the services are not
 * listening right now, not that device support is missing — and refusing the run on that reading
 * would turn a self-healing first launch into a permanent "wait for Xcode" loop (#2683).
 */
function isDeveloperDiskImageAnswerObservable(details: IosDeviceDetails): boolean {
  return details.tunnelState === 'connected' && details.bootState === 'booted';
}

function buildUnobservableDiskImageHint(details: IosDeviceDetails): string {
  return (
    `The device reported its developer disk image as unavailable while it was not observable ` +
    `(tunnelState=${details.tunnelState ?? 'unknown'}, bootState=${details.bootState ?? 'unknown'}). ` +
    'Unlock it, keep it connected by cable until `xcrun devicectl device info details` reports ' +
    'tunnelState=connected and bootState=booted, then retry.'
  );
}

/**
 * The device's own answer to "can this iPhone run development tooling right now" (#2683).
 *
 * This reads and never interprets: `developerModeStatus` is the owner's toggle in Settings >
 * Privacy & Security > Developer Mode, and `ddiServicesAvailable` is whether the device exposes
 * developer disk image services. Both are copied into their own field so the reader that draws a
 * verdict can tell that one arrived and the other did not, which is what stops an image complaint
 * from being answered as a toggle problem. What the states mean for a runner is decided by
 * `runner/runner-device-readiness.ts`.
 *
 * The one thing it refuses to report is an image answer that could not have been true: an
 * uncorroborated `ddiServicesAvailable: false` publishes the unavailability shape instead. The
 * toggle keeps its answer regardless, because a disabled toggle already explains an unavailable
 * image and comes from the paired record rather than from a live service.
 */
export async function readIosDeviceReadiness(
  device: DeviceInfo,
  timeoutBudgetMs = IOS_DEVICE_READINESS_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<IosDeviceReadiness> {
  const details = await readIosDeviceDetails(device, timeoutBudgetMs, signal);
  if (!details) {
    return {
      available: false,
      reason: 'device_readiness_unreadable',
      hint: IOS_DEVICE_READINESS_UNREADABLE_HINT,
    };
  }
  const developerMode = readDeveloperModeState(details.developerModeStatus);
  const developerDiskImage = readDeveloperDiskImageState(
    details.developerDiskImageServicesAvailable,
  );
  if (
    developerDiskImage === 'unavailable' &&
    developerMode !== 'disabled' &&
    !isDeveloperDiskImageAnswerObservable(details)
  ) {
    return {
      available: false,
      reason: 'device_readiness_unreadable',
      hint: buildUnobservableDiskImageHint(details),
    };
  }
  return {
    available: true,
    developerMode,
    developerDiskImage,
    remedies: IOS_DEVICE_READINESS_REMEDIES,
  };
}

/**
 * Only the two spellings CoreDevice uses are states. A missing key or a spelling we do not know
 * stays `unknown`: the point of asking the device is that we repeat what it said, so an answer we
 * cannot recognise cannot be read as either permission or accusation.
 */
function readDeveloperModeState(status: string | undefined): IosDeveloperModeState {
  const spelled = status?.toLowerCase();
  if (spelled === 'enabled') return 'enabled';
  if (spelled === 'disabled') return 'disabled';
  return 'unknown';
}

function readDeveloperDiskImageState(available: boolean | undefined): IosDeveloperDiskImageState {
  if (available === true) return 'available';
  if (available === false) return 'unavailable';
  return 'unknown';
}

export type IosDeviceLockState = {
  passcodeRequired?: boolean;
  unlockedSinceBoot?: boolean;
};

function clampDevicectlTimeout(budgetMs: number, maxMs: number) {
  const timeoutMs = Math.max(1, Math.min(maxMs, budgetMs));
  return {
    timeoutMs,
    timeoutSeconds: Math.max(IOS_DEVICECTL_MIN_TIMEOUT_SECONDS, Math.ceil(timeoutMs / 1000)),
  };
}

export function parseIosDeviceLockStatePayload(payload: unknown): IosDeviceLockState {
  const result = asRecord((payload as { result?: unknown } | undefined)?.result);
  if (!result) return {};
  const passcodeRequired = readBoolean(result.passcodeRequired);
  const unlockedSinceBoot = readBoolean(result.unlockedSinceBoot);
  return {
    ...(passcodeRequired !== undefined ? { passcodeRequired } : {}),
    ...(unlockedSinceBoot !== undefined ? { unlockedSinceBoot } : {}),
  };
}

/** Reads `devicectl device info lockState`; returns `null` on failure, timeout, or empty payload. */
export async function readIosDeviceLockState(
  device: DeviceInfo,
  timeoutBudgetMs = IOS_DEVICE_LOCK_STATE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<IosDeviceLockState | null> {
  if (!(timeoutBudgetMs > 0)) return null;
  const { timeoutMs, timeoutSeconds } = clampDevicectlTimeout(
    timeoutBudgetMs,
    IOS_DEVICE_LOCK_STATE_TIMEOUT_MS,
  );
  try {
    const outcome = await runIosDevicectlJsonRequest({
      jsonPrefix: 'agent-device-coredevice-lockstate',
      args: [
        'devicectl',
        'device',
        'info',
        'lockState',
        '--device',
        device.id,
        '--timeout',
        String(timeoutSeconds),
      ],
      signal,
      timeoutMs,
    });
    if (!outcome.ok) return null;
    const infoOutcome = readNonEmptyString(
      (outcome.payload as { info?: { outcome?: unknown } } | undefined)?.info?.outcome,
    );
    if (infoOutcome && infoOutcome !== 'success') return null;
    const state = parseIosDeviceLockStatePayload(outcome.payload);
    return state.passcodeRequired === undefined && state.unlockedSinceBoot === undefined
      ? null
      : state;
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

export type IosCopyTransportProbeResult =
  | { status: 'pass'; durationMs: number; fileCount?: number }
  | {
      status: 'timeout' | 'failed';
      durationMs: number;
      reason: 'device-locked' | 'coredevice-timeout' | 'probe-failed';
      detail?: string;
    };

function buildCopyTransportFailure(
  durationMs: number,
  timedOut: boolean,
  isLocked: boolean,
  detail: string | undefined,
): IosCopyTransportProbeResult {
  const reason = isLocked ? 'device-locked' : timedOut ? 'coredevice-timeout' : 'probe-failed';
  return {
    status: timedOut ? 'timeout' : 'failed',
    durationMs,
    reason,
    ...(detail ? { detail } : {}),
  };
}

function classifyCopyTransportOutcome(
  outcome: Awaited<ReturnType<typeof runIosDevicectlJsonRequest>>,
  durationMs: number,
  isLocked: boolean,
): IosCopyTransportProbeResult {
  if (outcome.ok) {
    const files = asRecord((outcome.payload as { result?: unknown } | undefined)?.result)?.files;
    return {
      status: 'pass',
      durationMs,
      ...(Array.isArray(files) ? { fileCount: files.length } : {}),
    };
  }
  if (outcome.reason === 'unreadable-json') {
    return buildCopyTransportFailure(durationMs, false, isLocked, outcome.cause);
  }
  const detail = outcome.result.stderr.trim() || outcome.result.stdout.trim() || undefined;
  const outputText = `${outcome.result.stdout}\n${outcome.result.stderr}`.toLowerCase();
  const timedOut = outputText.includes('coredeviceservice') && outputText.includes('timed out');
  return buildCopyTransportFailure(durationMs, timedOut, isLocked, detail);
}

/** Bounded read-only probe against `systemCrashLogs` to detect CoreDevice copy stalls. */
export async function probeIosCopyTransport(
  device: DeviceInfo,
  options: {
    timeoutBudgetMs?: number;
    lockState?: IosDeviceLockState | null;
    signal?: AbortSignal;
  } = {},
): Promise<IosCopyTransportProbeResult> {
  const isLocked = options.lockState?.passcodeRequired === true;
  const timeoutBudgetMs = options.timeoutBudgetMs ?? IOS_COPY_TRANSPORT_PROBE_TIMEOUT_MS;
  if (!(timeoutBudgetMs > 0)) {
    return buildCopyTransportFailure(0, true, isLocked, 'No time budget remaining');
  }
  const { timeoutMs, timeoutSeconds } = clampDevicectlTimeout(
    timeoutBudgetMs,
    IOS_COPY_TRANSPORT_PROBE_TIMEOUT_MS,
  );
  const startedAt = Date.now();
  try {
    const outcome = await runIosDevicectlJsonRequest({
      jsonPrefix: 'agent-device-coredevice-copy-probe',
      args: [
        'devicectl',
        'device',
        'info',
        'files',
        '--device',
        device.id,
        '--domain-type',
        'systemCrashLogs',
        '--timeout',
        String(timeoutSeconds),
      ],
      signal: options.signal,
      timeoutMs,
    });
    return classifyCopyTransportOutcome(outcome, Math.max(0, Date.now() - startedAt), isLocked);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    return buildCopyTransportFailure(
      Math.max(0, Date.now() - startedAt),
      isCommandTimeoutError(error),
      isLocked,
      detail,
    );
  }
}

export function resolveIosReadyHint(stdout: string, stderr: string): string {
  const devicectlHint = resolveIosDevicectlHint(stdout, stderr);
  if (devicectlHint) return devicectlHint;
  const text = `${stdout}\n${stderr}`.toLowerCase();
  if (text.includes('timed out waiting for all destinations')) {
    return 'Xcode destination did not become available in time. Keep device unlocked and retry.';
  }
  return IOS_DEVICECTL_DEFAULT_HINT;
}
