import type { DaemonWireRequest, InternalRequestOptions } from '@agent-device/contracts/command';
import type {
  LaunchConfirmation,
  LaunchConfirmationAbsent,
  LaunchConfirmationClientOutcome,
  LaunchConfirmationProbeFailure,
  LaunchConfirmationUnansweredReason,
} from '@agent-device/contracts/application-lifecycle-runtime';
import type {
  AgentDeviceDevice,
  AgentDeviceSession,
  AgentDeviceSessionDevice,
  AppDeployResult,
  AppInstallFromSourceResult,
  AppOpenResult,
  MaterializationReleaseResult,
  StartupPerfSample,
  DeviceSelectionMetadata,
} from '@agent-device/contracts/client';
import type { TargetShutdownResult } from '@agent-device/contracts/device';
import {
  isAppleOs,
  isApplePlatform,
  isPublicPlatform,
  isSerialAddressablePlatform,
  type AppleOS,
} from '@agent-device/kernel/device';
import {
  isSessionRuntimePlatform,
  readScriptDeliveryFailure,
  type ScriptDeliveryFailure,
  type SessionRuntimeHints,
} from '@agent-device/kernel/contracts';
import { readResponseWarnings } from '@agent-device/kernel/success-text';
import { AppError, type DaemonError } from '@agent-device/kernel/errors';
import { sanitizeErrorCause } from '@agent-device/kernel/redaction';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import {
  leaseScopeFromOptions,
  leaseScopeToRequestMeta,
} from '@agent-device/contracts/lease-scope';
import {
  asRecord,
  isRecord,
  readDeviceTarget,
  readNullableString,
  readOptionalDeviceKind,
  readOptionalString,
  readRequiredDeviceKind,
  readRequiredNumber,
  readRequiredPlatform,
  readRequiredString,
  stripUndefined,
} from '@agent-device/kernel/record';
import { buildAppIdentifiers, buildDeviceIdentifiers } from './client-identifiers.ts';

export { readOptionalString, readRequiredString } from '@agent-device/kernel/record';

const DEFAULT_SESSION_NAME = 'default';

export function normalizeDeployResult(
  data: Record<string, unknown>,
  session?: string,
): AppDeployResult {
  const bundleId = readOptionalString(data, 'bundleId');
  const pkg = readOptionalString(data, 'package');
  return {
    app: readRequiredString(data, 'app'),
    appPath: readRequiredString(data, 'appPath'),
    platform: readRequiredPlatform(data, 'platform'),
    appId: bundleId ?? pkg,
    ...(typeof data.launchTarget === 'string' ? { launchTarget: data.launchTarget } : {}),
    bundleId,
    package: pkg,
    identifiers: buildAppIdentifiers({ session, bundleId, packageName: pkg }),
  };
}

export function normalizeInstallFromSourceResult(
  data: Record<string, unknown>,
  session?: string,
): AppInstallFromSourceResult {
  const bundleId = readOptionalString(data, 'bundleId');
  const packageName = readOptionalString(data, 'packageName');
  const appId = bundleId ?? packageName ?? readOptionalString(data, 'appId');
  const launchTarget = readOptionalString(data, 'launchTarget') ?? packageName ?? bundleId ?? appId;
  if (!launchTarget) {
    throw new AppError('COMMAND_FAILED', 'Daemon response is missing "launchTarget".', {
      response: data,
    });
  }
  return {
    appName: readOptionalString(data, 'appName'),
    appId,
    bundleId,
    packageName,
    launchTarget,
    installablePath: readOptionalString(data, 'installablePath'),
    archivePath: readOptionalString(data, 'archivePath'),
    materializationId: readOptionalString(data, 'materializationId'),
    materializationExpiresAt: readOptionalString(data, 'materializationExpiresAt'),
    identifiers: buildAppIdentifiers({ session, bundleId, packageName, appId }),
  };
}

export function normalizeMaterializationReleaseResult(
  data: Record<string, unknown>,
): MaterializationReleaseResult {
  return {
    released: data.released === true,
    materializationId: readRequiredString(data, 'materializationId'),
    identifiers: {},
  };
}

export function normalizeDevice(value: unknown): AgentDeviceDevice {
  const { record, platform, id, name, target } = readClientDeviceIdentity(value, 'name');
  const appleOs = readAppleOs(record);
  return {
    platform,
    target,
    kind: readRequiredDeviceKind(record, 'kind'),
    id,
    name,
    booted: typeof record.booted === 'boolean' ? record.booted : undefined,
    // Additive Apple-OS discriminant; Apple platforms only — gate on the platform so
    // a non-Apple record with a stray appleOs value is not preserved.
    ...(isApplePlatform(platform) && appleOs ? { appleOs } : {}),
    ...readDeviceDescription(record),
    identifiers: buildDeviceIdentifiers(platform, id, name),
    ...readClaimedBy(record),
    ...buildClientDevicePlatformFields(platform, id),
  };
}

/**
 * Reads the optional presentation-only hardware model and OS version a daemon response carries,
 * for both a listed device and the device of an open session. Absent means the host or provider
 * reported nothing; it is never inferred here.
 */
function readDeviceDescription(
  record: Record<string, unknown>,
): Pick<AgentDeviceDevice, 'model' | 'osVersion'> {
  const model = readOptionalString(record, 'model');
  const osVersion = readOptionalString(record, 'osVersion');
  return {
    ...(model ? { model } : {}),
    ...(osVersion ? { osVersion } : {}),
  };
}

function readClaimedBy(record: Record<string, unknown>): Pick<AgentDeviceDevice, 'claimedBy'> {
  const value = record.claimedBy;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const claimedBy = value as Record<string, unknown>;
  const session = claimedBy.session;
  const workspace = claimedBy.workspace;
  if (typeof session !== 'string' || typeof workspace !== 'string') return {};
  return { claimedBy: { session, workspace } };
}

export function normalizeSession(value: unknown): AgentDeviceSession {
  const { record, platform, id, name, target } = readClientDeviceIdentity(value, 'name');
  const deviceName = readRequiredString(record, 'device');
  const appleOs = readAppleOs(record);
  const kind = readOptionalDeviceKind(record, 'kind');
  const identifiers = {
    session: name,
    ...buildDeviceIdentifiers(platform, id, deviceName),
  };
  return {
    name,
    address: readOptionalString(record, 'address'),
    createdAt: readRequiredNumber(record, 'createdAt'),
    sessionStateDir: readOptionalString(record, 'sessionStateDir'),
    runnerLogPath: readOptionalString(record, 'runnerLogPath'),
    device: {
      platform,
      target,
      id,
      name: deviceName,
      // Additive Apple-OS discriminant; present only when the daemon emits it (Apple devices).
      ...(appleOs ? { appleOs } : {}),
      // Model and OS version are the daemon's discovery read; a session whose host reported
      // neither carries neither.
      ...readDeviceDescription(record),
      ...(kind ? { kind } : {}),
      identifiers,
      ...buildClientDevicePlatformFields(platform, id, {
        simulatorSetPath: readNullableString(record, 'ios_simulator_device_set'),
      }),
    },
    identifiers,
  };
}

function readAppleOs(record: Record<string, unknown>): AppleOS | undefined {
  const value = record.appleOs;
  return isAppleOs(value) ? value : undefined;
}

function readClientDeviceIdentity(value: unknown, nameField: string) {
  const record = asRecord(value);
  return {
    record,
    platform: readRequiredPlatform(record, 'platform'),
    id: readRequiredString(record, 'id'),
    name: readRequiredString(record, nameField),
    target: readDeviceTarget(record, 'target'),
  };
}

function buildClientDevicePlatformFields(
  platform: AgentDeviceDevice['platform'],
  id: string,
  options: { simulatorSetPath?: string | null; serial?: string } = {},
): Pick<AgentDeviceSessionDevice, 'ios' | 'android' | 'harmonyos' | 'vega'> {
  if (platform === 'ios') {
    return {
      ios: {
        udid: id,
        ...(options.simulatorSetPath !== undefined
          ? { simulatorSetPath: options.simulatorSetPath }
          : {}),
      },
    };
  }
  if (!isSerialAddressablePlatform(platform)) return {};
  const serial = options.serial ?? id;
  if (platform === 'android') return { android: { serial } };
  if (platform === 'harmonyos') return { harmonyos: { serial } };
  return { vega: { serial } };
}

export function normalizeRuntimeHints(value: unknown): SessionRuntimeHints | undefined {
  if (!isRecord(value)) return undefined;
  const platform = value.platform;
  const metroHost = readOptionalString(value, 'metroHost');
  const metroPort = typeof value.metroPort === 'number' ? value.metroPort : undefined;
  const bundleUrl = readOptionalString(value, 'bundleUrl');
  const launchUrl = readOptionalString(value, 'launchUrl');
  return {
    platform: isSessionRuntimePlatform(platform) ? platform : undefined,
    metroHost,
    metroPort,
    bundleUrl,
    launchUrl,
  };
}

export function normalizeMetroPreferencesNotWritten(
  value: unknown,
): Pick<AppOpenResult, 'metroPreferencesNotWritten'> {
  const reason = isRecord(value) ? value.reason : undefined;
  return reason === 'android_run_as_unavailable' ? { metroPreferencesNotWritten: { reason } } : {};
}

export function normalizeOpenDevice(
  value: Record<string, unknown>,
): AgentDeviceSessionDevice | undefined {
  const platform = value.platform;
  const id = readOptionalString(value, 'id');
  const name = readOptionalString(value, 'device');
  if (!isPublicPlatform(platform) || !id || !name) {
    return undefined;
  }
  const target = readDeviceTarget(value, 'target');
  const kind = readOptionalDeviceKind(value, 'kind');
  const serial = isSerialAddressablePlatform(platform)
    ? (readOptionalString(value, 'serial') ?? id)
    : undefined;
  const identifiers = {
    ...buildDeviceIdentifiers(platform, id, name),
    ...(serial ? { serial } : {}),
  };
  return {
    platform,
    target,
    id,
    name,
    // The daemon echoes what discovery or the provider reported; an absent field stays absent.
    ...readDeviceDescription(value),
    ...(kind ? { kind } : {}),
    identifiers,
    ...buildClientDevicePlatformFields(
      platform,
      platform === 'ios' ? (readOptionalString(value, 'device_udid') ?? id) : id,
      {
        simulatorSetPath: readNullableString(value, 'ios_simulator_device_set'),
        serial,
      },
    ),
  };
}

const DEVICE_SELECTION_REASONS: readonly DeviceSelectionMetadata['reason'][] = [
  'explicit-selector',
  'existing-session',
  'single-booted-local',
  'single-bootable-local',
  'single-app-installed-local',
  'newest-bootable-local',
  'preferred-local',
  'single-provider-device',
];

const DEVICE_SELECTION_SOURCES: readonly DeviceSelectionMetadata['source'][] = [
  'session',
  'local',
  'provider',
];

export function normalizeDeviceSelection(value: unknown): DeviceSelectionMetadata | undefined {
  if (!isRecord(value)) return undefined;
  const { reason, source, candidateCount, bootOccurred } = value;
  if (
    !DEVICE_SELECTION_REASONS.includes(reason as DeviceSelectionMetadata['reason']) ||
    !DEVICE_SELECTION_SOURCES.includes(source as DeviceSelectionMetadata['source']) ||
    typeof candidateCount !== 'number' ||
    !Number.isInteger(candidateCount) ||
    candidateCount < 0 ||
    typeof bootOccurred !== 'boolean'
  ) {
    return undefined;
  }
  return {
    reason: reason as DeviceSelectionMetadata['reason'],
    source: source as DeviceSelectionMetadata['source'],
    candidateCount,
    bootOccurred,
  };
}

export function normalizeStartupSample(value: unknown): StartupPerfSample | undefined {
  if (!isRecord(value)) return undefined;
  if (
    typeof value.durationMs !== 'number' ||
    typeof value.measuredAt !== 'string' ||
    typeof value.method !== 'string'
  ) {
    return undefined;
  }
  return {
    durationMs: value.durationMs,
    measuredAt: value.measuredAt,
    method: value.method,
    appTarget: readOptionalString(value, 'appTarget'),
    appBundleId: readOptionalString(value, 'appBundleId'),
  };
}

export function normalizeTargetShutdownResult(value: unknown): TargetShutdownResult | undefined {
  if (!isRecord(value)) return undefined;
  if (
    typeof value.success !== 'boolean' ||
    typeof value.exitCode !== 'number' ||
    typeof value.stdout !== 'string' ||
    typeof value.stderr !== 'string'
  ) {
    return undefined;
  }
  const error = normalizeDaemonError(value.error);
  return {
    success: value.success,
    exitCode: value.exitCode,
    stdout: value.stdout,
    stderr: value.stderr,
    ...(error ? { error } : {}),
  };
}

/**
 * The one normalizer for daemon errors riding inside otherwise-ok results
 * (target-shutdown reports, the open initial-snapshot failure).
 * Preserves the FULL shape — hint/details/diagnosticId/logPath plus the
 * additive retriable/supportedOn signals — never a code+message truncation,
 * so recovery guidance survives to Node/CLI JSON callers.
 */
const DAEMON_ERROR_STRING_FIELDS = ['hint', 'diagnosticId', 'logPath', 'supportedOn'] as const;

function normalizeDaemonError(value: unknown): DaemonError | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.code !== 'string' || typeof value.message !== 'string') return undefined;
  const error: DaemonError = { code: value.code, message: value.message };
  Object.assign(error, normalizeDaemonErrorCause(value.cause));
  for (const field of DAEMON_ERROR_STRING_FIELDS) {
    const candidate = value[field];
    if (typeof candidate === 'string') error[field] = candidate;
  }
  if (isRecord(value.details)) error.details = value.details;
  if (typeof value.retriable === 'boolean') error.retriable = value.retriable;
  return error;
}

function normalizeDaemonErrorCause(value: unknown): Pick<DaemonError, 'cause'> | undefined {
  const cause = sanitizeErrorCause(value);
  return cause ? { cause } : undefined;
}

/**
 * Open composition extras on an ok open response: the initial
 * snapshot when the composed capture succeeded, or the FULL capture
 * error (never a code+message truncation) when open succeeded and the
 * composed snapshot did not — the session is open and usable either way.
 */
export function normalizeOpenSnapshotComposition(
  data: Record<string, unknown>,
): Pick<AppOpenResult, 'snapshot' | 'initialSnapshotError' | 'targetActivation'> {
  const initialSnapshotError = normalizeDaemonError(data.initialSnapshotError);
  return {
    ...(data.snapshot && typeof data.snapshot === 'object'
      ? { snapshot: data.snapshot as Record<string, unknown> }
      : {}),
    ...(initialSnapshotError ? { initialSnapshotError } : {}),
    ...(data.targetActivation ? { targetActivation: data.targetActivation } : {}),
  };
}

/**
 * The launch confirmation an open response reports, keyed on the typed outcome. An outcome or
 * reason outside the typed set is dropped rather than guessed, as is a probe step outside its
 * typed set; warnings travel separately and still reach the caller. An `unanswered` whose reason
 * the client does not recognize (version skew) stays `unanswered` without a reason: the prompt is
 * on the device either way. With no outcome, the only report left is the typed probe-failure step.
 */
export function normalizeLaunchConfirmation(
  data: Record<string, unknown>,
): LaunchConfirmationClientOutcome | LaunchConfirmationAbsent {
  const outcome = readLaunchConfirmationOutcome(data.launchConfirmation);
  if (outcome === 'accepted') return { launchConfirmation: 'accepted' };
  if (outcome === 'unanswered') {
    const reason = readLaunchConfirmationReason(data.launchConfirmationReason);
    return reason
      ? { launchConfirmation: 'unanswered', launchConfirmationReason: reason }
      : { launchConfirmation: 'unanswered' };
  }
  const probeFailure = readLaunchConfirmationProbeFailure(data.launchConfirmationProbeFailure);
  return probeFailure ? { launchConfirmationProbeFailure: probeFailure } : {};
}

function readLaunchConfirmationOutcome(value: unknown): LaunchConfirmation | undefined {
  switch (value) {
    case 'accepted':
    case 'unanswered':
      return value;
    default:
      return undefined;
  }
}

function readLaunchConfirmationReason(
  value: unknown,
): LaunchConfirmationUnansweredReason | undefined {
  switch (value) {
    case 'alert-unrecognized':
    case 'url-owner-unresolved':
      return value;
    default:
      return undefined;
  }
}

function readLaunchConfirmationProbeFailure(
  value: unknown,
): LaunchConfirmationProbeFailure | undefined {
  switch (value) {
    case 'alert-read':
    case 'alert-accept':
    case 'runner':
      return value;
    default:
      return undefined;
  }
}

export function readSnapshotNodes(value: unknown): SnapshotNode[] {
  // Snapshot nodes are produced by the daemon snapshot pipeline and treated as trusted here.
  return Array.isArray(value) ? (value as SnapshotNode[]) : [];
}

export function buildMeta(options: InternalRequestOptions): DaemonWireRequest['meta'] {
  const leaseScope = leaseScopeFromOptions(options);
  return stripUndefined({
    requestId: options.requestId,
    cwd: options.cwd,
    sessionExplicit: options.session !== undefined,
    debug: options.debug,
    includeCost: options.cost,
    responseLevel: options.responseLevel,
    coordinateUnit: options.coordinateUnit,
    coordinateDensity: options.coordinateDensity,
    lockPolicy: options.lockPolicy,
    lockPlatform: options.lockPlatform,
    ...leaseScopeToRequestMeta(leaseScope),
    sessionIsolation: options.sessionIsolation,
    installSource: options.installSource,
    retainMaterializedPaths: options.retainMaterializedPaths,
    materializedPathRetentionMs: options.materializedPathRetentionMs,
    materializationId: options.materializationId,
  });
}

export function resolveSessionName(session: string | undefined): string {
  return session ?? DEFAULT_SESSION_NAME;
}

/**
 * The disclosure fields a successful action carries when a remote recording's script version did not
 * reach its caller file (ADR 0016, #4564).
 *
 * A script delivery failure never changes the outcome of the action that recorded the version, so
 * the response stays successful and these two fields are the only channel that says the file is
 * stale. Every SDK result that can carry a script version reads them through this one owner, so no
 * surface can drop the disclosure while another keeps it.
 */
export function readScriptDeliveryDisclosure(data: Record<string, unknown>): {
  warnings?: string[];
  scriptDeliveryFailure?: ScriptDeliveryFailure;
} {
  const warnings = readResponseWarnings(data);
  const scriptDeliveryFailure = readScriptDeliveryFailure(data);
  return {
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(scriptDeliveryFailure === undefined ? {} : { scriptDeliveryFailure }),
  };
}
