import type { InfrastructureAdbFailure } from '@agent-device/contracts/boot-failure';
type AndroidAdbFailureReason =
  | InfrastructureAdbFailure
  | 'timeout'
  | 'device_not_found'
  | 'multiple_devices'
  | 'no_devices'
  | 'connection_dropped'
  | 'server_version_mismatch'
  | 'install_insufficient_storage'
  | 'install_update_incompatible'
  | 'install_version_downgrade'
  | 'install_failed';

export type AndroidAdbFailureClassification = Readonly<{
  reason: AndroidAdbFailureReason;
  hint: string;
  retriable?: boolean;
  /** The host adb refused the command before it reached the device, so it had no effect there. */
  hostRefusal?: true;
}>;

type AndroidAdbFailureMatcher = readonly [
  pattern: RegExp,
  failure: AndroidAdbFailureClassification,
  options?: Readonly<{
    matchStdout?: true;
    /** Anchored shape of the host adb's first stderr line when it issues this refusal before the command leaves the host. */
    hostRefusal?: RegExp;
  }>,
];

const HOST_REFUSAL_PREFIX = String.raw`(?:adb|error): `;

function hostRefusalHead(body: string): RegExp {
  return new RegExp(`^${HOST_REFUSAL_PREFIX}${body}$`);
}

const ANDROID_ADB_DEVICE_OFFLINE_FAILURE = {
  reason: 'device_offline',
  hint: 'The device is connected but offline — wait for it to finish booting or run adb reconnect, then retry.',
  retriable: true,
} as const satisfies AndroidAdbFailureClassification;

const INSTALL_UPDATE_INCOMPATIBLE = /install_failed_update_incompatible/i;

const ANDROID_ADB_FAILURE_MATCHERS: readonly AndroidAdbFailureMatcher[] = [
  [
    /device unauthorized|device still authorizing/,
    {
      reason: 'device_unauthorized',
      hint: 'USB debugging is not authorized — accept the authorization prompt on the device screen (re-plug the cable if none appears), then retry.',
    },
    { hostRefusal: hostRefusalHead(String.raw`device (?:unauthorized|still authorizing)\.?`) },
  ],
  [
    /device offline/,
    ANDROID_ADB_DEVICE_OFFLINE_FAILURE,
    { hostRefusal: hostRefusalHead(String.raw`device (?:'[^']*' )?offline`) },
  ],
  [
    /more than one (?:device\/emulator|device and emulator)/,
    {
      reason: 'multiple_devices',
      hint: 'Multiple Android devices are connected — pass --serial <serial> (see adb devices) to select one.',
    },
    {
      hostRefusal: hostRefusalHead(
        String.raw`more than one (?:device/emulator|device and emulator)`,
      ),
    },
  ],
  [
    /no devices\/emulators found|no devices found/,
    {
      reason: 'no_devices',
      hint: 'No Android devices detected — boot an emulator or connect a device and verify it appears in adb devices.',
    },
    { hostRefusal: hostRefusalHead(String.raw`no devices(?:/emulators)? found`) },
  ],
  [
    /device (?:'[^']*' )?not found/,
    {
      reason: 'device_not_found',
      hint: 'The device disconnected or is restarting — verify it is listed in adb devices, then retry.',
      retriable: true,
    },
    { hostRefusal: hostRefusalHead(String.raw`device (?:'[^']*' )?not found`) },
  ],
  [
    /adb server version \(\d+\) doesn't match this client/,
    {
      reason: 'server_version_mismatch',
      hint: 'Multiple adb installs conflict — adb restarts its server automatically, so retry; align PATH to a single adb to stop recurrences.',
      retriable: true,
    },
  ],
  [
    /transport error|connection reset|broken pipe|protocol fault/,
    {
      reason: 'connection_dropped',
      hint: 'The adb connection dropped — retry; if it persists, run adb kill-server and reconnect the device.',
      retriable: true,
    },
  ],
  [
    /install_failed_insufficient_storage/,
    {
      reason: 'install_insufficient_storage',
      hint: 'The device is out of storage — free up space or uninstall unused apps, then retry the install.',
    },
    { matchStdout: true },
  ],
  [
    INSTALL_UPDATE_INCOMPATIBLE,
    {
      reason: 'install_update_incompatible',
      hint: 'The installed app has an incompatible signature — uninstall the existing app first, then retry the install.',
    },
    { matchStdout: true },
  ],
  [
    /install_failed_version_downgrade/,
    {
      reason: 'install_version_downgrade',
      hint: 'The APK is older than the installed app — uninstall the app first (or install with downgrade allowed), then retry.',
    },
    { matchStdout: true },
  ],
  [
    /install_failed_\w+|install_parse_failed_\w+/,
    {
      reason: 'install_failed',
      hint: 'The Android package installer rejected the APK — see the INSTALL_FAILED code in the error output for the exact cause.',
    },
    { matchStdout: true },
  ],
];

const ANDROID_ADB_TIMEOUT_FAILURE: AndroidAdbFailureClassification = Object.freeze({
  reason: 'timeout',
  hint: 'adb timed out — the adb server may be wedged. Run adb kill-server && adb start-server, check adb devices, then retry.',
});

const ANDROID_HELPER_INSTALL_TIMEOUT_HINT =
  'The helper install timed out — some OEM builds (ColorOS is one) hold the first install of each package behind a system install-confirmation dialog and adb waits for it. Check the device screen, confirm any pending install prompt, then retry; if none is showing, run adb kill-server && adb start-server and retry.';

/** The fixed trailer lines adb appends to a device_unauthorized refusal. */
const HOST_REFUSAL_TRAILER =
  /^(?:this adb server's \$adb_vendor_keys is not set|try 'adb kill-server' if that seems wrong\.|(?:otherwise|please) check (?:for|the) (?:a )?confirmation dialog on your device\.)$/;

function classifyHostRefusal(
  stderrText: string,
  stdoutText: string,
): AndroidAdbFailureClassification | undefined {
  if (stdoutText !== '') return undefined;
  const [head, ...trailer] = stderrText
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (head === undefined || !trailer.every((line) => HOST_REFUSAL_TRAILER.test(line))) {
    return undefined;
  }
  const row = ANDROID_ADB_FAILURE_MATCHERS.find(([, , options]) =>
    options?.hostRefusal?.test(head),
  );
  return row && { ...row[1], hostRefusal: true };
}

/** An install can report a package failure alongside an earlier-matching transport diagnostic. */
export function hasAndroidAdbInstallSignatureMismatch(result: {
  stdout: string;
  stderr: string;
}): boolean {
  return (
    INSTALL_UPDATE_INCOMPATIBLE.test(result.stdout) ||
    INSTALL_UPDATE_INCOMPATIBLE.test(result.stderr)
  );
}

export function classifyAndroidAdbFailure(
  stderr: string,
  stdout = '',
): AndroidAdbFailureClassification | undefined {
  const stderrText = stderr.toLowerCase();
  const stdoutText = stdout.toLowerCase();
  const refusal = classifyHostRefusal(stderrText, stdoutText);
  if (refusal) return refusal;
  for (const [pattern, classification, options] of ANDROID_ADB_FAILURE_MATCHERS) {
    if (pattern.test(stderrText) || (options?.matchStdout && pattern.test(stdoutText))) {
      return classification;
    }
  }
  return undefined;
}

import { AppError, discloseDispatch, type ReasonTable } from '@agent-device/kernel/errors';
import { execFailureDetails, isCommandTimeoutError } from '@agent-device/host-kit/command';
import type { HostCommandResult } from '@agent-device/contracts/platform-runtime-host';
import type { AndroidAdbExecutorResult } from './adb-transport.ts';

/**
 * Enriches a failed adb command error in place with the classified hint,
 * `retriable` flag, machine-readable `adbFailure` family, and `adbHostRefusal` when the host adb
 * refused the command before it reached the device, so every adb call
 * site surfaces guidance without per-site classification. Exec-layer timeouts
 * classify as `timeout` even though they leave no stderr. No-op for errors that
 * are not adb command failures or that carry no recognized failure signal; an
 * existing hint or retriable verdict is never overwritten.
 */
export function attachAdbFailureHint<T>(
  error: T,
  resultFailure?: AndroidAdbFailureClassification | null,
): T {
  if (!(error instanceof AppError) || error.code !== 'COMMAND_FAILED') return error;
  const classification =
    resultFailure === undefined ? classifyAdbCommandError(error) : resultFailure;
  if (!classification) return error;
  error.details = {
    ...error.details,
    adbFailure: classification.reason,
    ...(classification.hostRefusal ? { adbHostRefusal: true } : {}),
    ...(typeof error.details?.hint === 'string' ? {} : { hint: classification.hint }),
    ...(classification.retriable !== undefined && error.details?.retriable === undefined
      ? { retriable: classification.retriable }
      : {}),
  };
  return error;
}

/**
 * Rewrites the hint on a helper-APK install timeout to name the likelier cause. Some OEM builds
 * (ColorOS is one) hold the package installer open on a system install-confirmation dialog for
 * the first install of a package; the command yields no stderr, so the generic timeout hint reads
 * as a wedged adb server and points away from the only fix. Reach it only through
 * `installAndroidHelperPackage`, the Android helper install seam: every other adb timeout keeps
 * the generic advice. Only that generic advice is replaced — a hint curated nearer the failure
 * (a provider's own advice, or a request cancellation) survives, as elsewhere in this module.
 */
export function attachAndroidHelperInstallTimeoutHint<T>(error: T): T {
  if (!isCommandTimeoutError(error)) return error;
  const curatedHint = error.details?.hint;
  if (typeof curatedHint === 'string' && curatedHint !== ANDROID_ADB_TIMEOUT_FAILURE.hint) {
    return error;
  }
  const classified = attachAdbFailureHint(error);
  classified.details = { ...classified.details, hint: ANDROID_HELPER_INSTALL_TIMEOUT_HINT };
  return classified;
}

// Timeout wins over text matchers: the exec layer deliberately builds timeout
// errors around "timed out after Nms" because partial output from the killed
// process is untrustworthy — classifying that partial stderr (e.g. flagging a
// half-written transport line retriable) would point away from the real fix.
function classifyAdbCommandError(error: AppError): AndroidAdbFailureClassification | undefined {
  if (typeof error.details?.timeoutMs === 'number') return ANDROID_ADB_TIMEOUT_FAILURE;
  const stderr = typeof error.details?.stderr === 'string' ? error.details.stderr : '';
  const stdout = typeof error.details?.stdout === 'string' ? error.details.stdout : '';
  return classifyAndroidAdbFailure(stderr, stdout);
}

/**
 * Builds the COMMAND_FAILED AppError for a failed `allowFailure` adb result and
 * runs it through the failure classifier. This is the shared construction point
 * for call sites that tolerate a failure to inspect it and then throw — those
 * errors never cross the executor throw path, so they classify here instead.
 * Site-provided `details` win on key collisions, and a site `hint` is preserved
 * over the classified one.
 *
 * Nonzero exits set processExitError so normalizeError appends the first stderr
 * line to the curated message — the classified hint and stderr-excerpt
 * enrichment compose instead of competing. Semantic failures thrown at exit 0
 * (e.g. an `am start` error printed on a successful exit) stay unflagged so a
 * stray stderr line never decorates a message the process exit does not back up.
 */
export function androidAdbResultError(
  message: string,
  result: Pick<AndroidAdbExecutorResult, 'exitCode' | 'stdout' | 'stderr' | 'failure'>,
  details?: Record<string, unknown>,
): AppError {
  const failureDetails =
    result.exitCode === 0
      ? { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, ...details }
      : {
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
          processExitError: true,
          ...details,
        };
  return attachAdbFailureHint(
    new AppError('COMMAND_FAILED', message, failureDetails),
    result.failure,
  );
}

/** Gives a `COMMAND_FAILED` without a reason this one in place; a more specific reason stays. */
export function withFailureReason<T>(error: T, reason: string, phase: string): T {
  if (error instanceof AppError && error.code === 'COMMAND_FAILED' && !error.details?.reason) {
    error.details = { phase, ...error.details, reason };
  }
  return error;
}

export function withAdbFailureHints<Args extends unknown[], Result>(
  call: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return async (...args) => {
    try {
      return await call(...args);
    } catch (error) {
      throw attachAdbFailureHint(error);
    }
  };
}

export function androidDiscoveryCommandError(
  message: string,
  result: HostCommandResult,
  fallbackHint: string,
): AppError {
  const failure = classifyAndroidAdbFailure(result.stderr, result.stdout);
  const details = execFailureDetails(result);
  // Precedence: the adb classification, then a missing-tool hint, then the caller's fallback.
  return new AppError('COMMAND_FAILED', message, {
    ...details,
    hint: failure?.hint ?? (typeof details.hint === 'string' ? details.hint : fallbackHint),
    ...(failure ? { adbFailure: failure.reason } : {}),
    ...(failure?.retriable === undefined ? {} : { retriable: failure.retriable }),
  });
}

export function attachAndroidDiscoveryTimeout<T>(error: T): T {
  if (!isCommandTimeoutError(error)) return error;
  error.details = {
    ...error.details,
    adbFailure: ANDROID_ADB_TIMEOUT_FAILURE.reason,
    ...(typeof error.details?.hint === 'string'
      ? {}
      : {
          hint: ANDROID_ADB_TIMEOUT_FAILURE.hint,
        }),
  };
  return error;
}

/** One adb input send's failure: adb that never started or a host adb refusal delivered nothing; otherwise it may have. */
export function discloseAdbInputDispatch(error: unknown): unknown {
  if (!(error instanceof AppError)) return error;
  return discloseDispatch(
    error,
    error.code === 'TOOL_MISSING' || isAdbHostRefusal(error) ? 'no' : 'unknown',
  );
}

/** Whether the host adb refused the command before it reached the device, so it had no effect there. */
export function isAdbHostRefusal(error: AppError): boolean {
  return error.details?.adbHostRefusal === true;
}

/** Only a host refusal establishes that the target serial is missing. */
export function isMissingAdbDeviceRefusal(error: unknown): error is AppError {
  if (!(error instanceof AppError) || error.code !== 'COMMAND_FAILED' || !isAdbHostRefusal(error))
    return false;
  const failure = error.details?.adbFailure;
  return failure === 'device_not_found' || failure === 'no_devices';
}

/** A probe may tolerate a nonzero device exit, but a missing device never ran the probe. */
export function throwIfAdbDeviceMissing(
  result: AndroidAdbExecutorResult,
  details?: Record<string, unknown>,
): void {
  if (result.exitCode === 0 || (!result.failure && !result.stderr)) return;
  const error = androidAdbResultError('Android device unavailable', result, details);
  if (isMissingAdbDeviceRefusal(error)) throw error;
}

/** Translate a missing serial only for operations that require an online target. */
export async function withRequiredAdbDevice<T>(serial: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isMissingAdbDeviceRefusal(error)) throw error;
    throw new AppError(
      'DEVICE_NOT_FOUND',
      `No online Android device with serial ${serial}`,
      { ...error.details, serial },
      error,
    );
  }
}

const HOST_SERIAL_EXCLUSION_REASONS = {
  // A managed route published this serial on the host adb server and still owns it.
  heldByProvider: { reason: 'android-host-serial-held-by-provider' },
} as const satisfies ReasonTable<'android host serial'>;

/** Serials a managed route published on the host adb server, counted by owner. */
const excludedSerialCounts = new Map<string, number>();
const excludedSerials = (): Map<string, number> => excludedSerialCounts;

/**
 * Keeps a serial that a managed route publishes on the host adb server, such as a provider tunnel,
 * out of host discovery and host use until the returned release runs. The owner excludes the serial
 * before it connects the endpoint and releases it after the disconnect, so no host caller can select
 * the device in between: a host caller has no authority over the lease behind it.
 */
export function excludeAndroidHostSerial(serial: string): () => void {
  const exclusions = excludedSerials();
  exclusions.set(serial, (exclusions.get(serial) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (exclusions.get(serial) ?? 1) - 1;
    if (count > 0) exclusions.set(serial, count);
    else exclusions.delete(serial);
  };
}

export function isAndroidHostSerialExcluded(serial: string): boolean {
  return excludedSerials().has(serial);
}

export function assertAndroidHostSerialAvailable(serial: string): void {
  if (!isAndroidHostSerialExcluded(serial)) return;
  throw new AppError(
    'DEVICE_IN_USE',
    `Android device ${serial} belongs to a provider session and is not available to host commands.`,
    {
      reason: HOST_SERIAL_EXCLUSION_REASONS.heldByProvider.reason,
      serial,
      hint: 'Run commands for this device through the provider session that owns it.',
    },
  );
}
