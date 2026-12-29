import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import { deviceShellArgv } from '@agent-device/kernel/device-shell';
import { AppError, asAppError, type ReasonTable } from '@agent-device/kernel/errors';
import { execFailureDetails, isCommandTimeoutError } from '@agent-device/host-kit/command';
import { escapeXmlTextAndAttribute } from '@agent-device/xml';
import {
  RUNTIME_HINT_WRITE_REASONS,
  type RuntimeHintValues,
} from '@agent-device/contracts/application-lifecycle-runtime';
import {
  resolveRuntimeTransportHints,
  type ResolvedRuntimeTransport,
} from '@agent-device/host-kit/runtime-transport-hints';
import { loadAndroidMechanics } from './platform-runtime-android-mechanics.ts';

// React Native's PackagerConnectionSettings/DevInternalSettings read debug_http_host via
// PreferenceManager.getDefaultSharedPreferences(context), which resolves to
// `<packageName>_preferences.xml`, not a React Native-specific file. We write both that file
// and the legacy ReactNativeDevPrefs.xml path (kept in case some RN fork/version reads it) so
// the hint reaches the app either way.
const ANDROID_LEGACY_DEV_PREFS_PATH = 'shared_prefs/ReactNativeDevPrefs.xml';
const ANDROID_DEBUG_HOST_KEY = 'debug_http_host';
const ANDROID_HTTPS_KEY = 'dev_server_https';
const IOS_JS_LOCATION_KEY = 'RCT_jsLocation';
const IOS_PACKAGER_SCHEME_KEY = 'RCT_packager_scheme';
const ANDROID_RUN_AS_HINT =
  'React Native runtime hints require adb run-as access to the app sandbox. Verify the app is debuggable and the selected package/device are correct.';
const ANDROID_RUN_AS_PRIVILEGE_HINT =
  'adb run-as cannot drop privileges on this device. Run Metro on port 8081 and open with --metro-port 8081, or use a device image where run-as works for debuggable apps.';
/** The privilege drop run-as makes for every package, which AOSP reports as `run-as: <call> failed`. */
const ANDROID_RUN_AS_PRIVILEGE_FAILURE =
  /^run-as: (?:(?:setegid|setresgid|setresuid|setgroups)\b.* failed|could not set capabilities)/m;
const ANDROID_WRITE_HINT =
  'adb run-as succeeded, but writing React Native dev-server preferences failed. Inspect stderr/details for the failing shell command.';
const ANDROID_PROBE_HINT =
  'adb shell run-as probe failed. Check adb connectivity and that the device is reachable. Inspect stderr/details for more information.';
/** Why an Android runtime hint step failed; `details.phase` names the step. */
const ANDROID_RUNTIME_HINTS_REASONS = {
  // `adb shell run-as` refused the app sandbox, usually because the app is not debuggable.
  runAsDenied: { reason: 'android-run-as-denied', commands: ['close'] },
  // The `run-as` probe of the app sandbox failed for another reason, such as an adb failure.
  probeFailed: { reason: 'android-runtime-hints-probe-failed', commands: ['close'] },
  // The app sandbox answered the probe, but writing the dev-server preferences failed.
  writeFailed: { reason: 'android-runtime-hints-write-failed', commands: ['close'] },
} as const satisfies ReasonTable<'open'>;
const ANDROID_RUNTIME_HINTS_STEPS = {
  probe: {
    phase: 'probe-runtime-hints',
    message: 'Failed to probe Android app sandbox',
    reason: ANDROID_RUNTIME_HINTS_REASONS.probeFailed.reason,
    hint: ANDROID_PROBE_HINT,
  },
  write: {
    phase: 'write-runtime-hints',
    message: 'Failed to write Android runtime hints',
    reason: ANDROID_RUNTIME_HINTS_REASONS.writeFailed.reason,
    hint: ANDROID_WRITE_HINT,
  },
} as const;
const DEFAULT_ANDROID_PREFS_XML = [
  '<?xml version="1.0" encoding="utf-8" standalone="yes" ?>',
  '<map>',
  '</map>',
  '',
].join('\n');

export async function applyRuntimeHintValues(params: {
  device: DeviceInfo;
  appId?: string;
  values: RuntimeHintValues;
}): Promise<void> {
  const { device, appId, values } = params;
  if (!appId) return;
  const transport = resolveRuntimeTransportHints({
    metroHost: values.metroHost,
    metroPort: values.metroPort ? Number(values.metroPort) : undefined,
    bundleUrl: values.bundleUrl,
  });
  if (!transport) return;

  if (device.platform === 'android') {
    await applyAndroidRuntimeHints(device, appId, transport);
    return;
  }

  if (isIosFamily(device) && device.kind === 'simulator') {
    await applyIosSimulatorRuntimeHints(device, appId, transport);
  }
}

export async function clearRuntimeHintValues(params: {
  device: DeviceInfo;
  appId?: string;
}): Promise<void> {
  const { device, appId } = params;
  if (!appId) return;

  if (device.platform === 'android') {
    await clearAndroidRuntimeHints(device, appId);
    return;
  }

  if (isIosFamily(device) && device.kind === 'simulator') {
    await clearIosSimulatorRuntimeHints(device, appId);
  }
}

function androidDevPrefsPaths(packageName: string): string[] {
  return [`shared_prefs/${packageName}_preferences.xml`, ANDROID_LEGACY_DEV_PREFS_PATH];
}

async function applyAndroidRuntimeHints(
  device: DeviceInfo,
  packageName: string,
  transport: ResolvedRuntimeTransport,
): Promise<void> {
  await assertAndroidRuntimePackageName(packageName);
  const files: Array<{ path: string; xml: string }> = [];
  for (const prefsPath of androidDevPrefsPaths(packageName)) {
    const currentXml = await readAndroidDevPrefs(device, packageName, prefsPath);
    let xml = upsertAndroidStringPref(
      currentXml,
      ANDROID_DEBUG_HOST_KEY,
      `${transport.host}:${transport.port}`,
    );
    xml = upsertAndroidBooleanPref(xml, ANDROID_HTTPS_KEY, transport.scheme === 'https');
    files.push({ path: prefsPath, xml });
  }
  await writeAndroidDevPrefs(device, packageName, files);
}

async function clearAndroidRuntimeHints(device: DeviceInfo, packageName: string): Promise<void> {
  await assertAndroidRuntimePackageName(packageName);
  const files: Array<{ path: string; xml: string }> = [];
  for (const prefsPath of androidDevPrefsPaths(packageName)) {
    const currentXml = await readAndroidDevPrefs(device, packageName, prefsPath);
    const withoutHost = removeAndroidPrefEntry(currentXml, ANDROID_DEBUG_HOST_KEY);
    const xml = removeAndroidPrefEntry(withoutHost, ANDROID_HTTPS_KEY);
    if (xml !== currentXml) files.push({ path: prefsPath, xml });
  }
  if (files.length === 0) return;
  await writeAndroidDevPrefs(device, packageName, files);
}

/** Android mechanics stay implementation-lazy until an admitted Android hint operation runs. */
async function runRuntimeHintsAndroidAdb(
  device: DeviceInfo,
  args: readonly string[],
  options?: Readonly<{ allowFailure?: boolean; stdin?: string }>,
) {
  const { runAndroidAdb } = await loadAndroidMechanics();
  return await runAndroidAdb(device, args, options);
}

/**
 * One read of the app sandbox. A nonzero exit is the caller's to read. A call that throws, such as a
 * host that cannot start adb, keeps its own message and cause unless its output is a run-as denial.
 */
async function readAndroidAppSandbox(
  device: DeviceInfo,
  packageName: string,
  args: readonly string[],
) {
  try {
    return await runRuntimeHintsAndroidAdb(device, args, { allowFailure: true });
  } catch (error) {
    if (!(error instanceof AppError) || isAndroidRunAsDeniedError(error))
      throw androidRuntimeHintsError(error, packageName, 'probe');
    const { withFailureReason } = await loadAndroidMechanics();
    const { reason, phase } = ANDROID_RUNTIME_HINTS_STEPS.probe;
    throw withFailureReason(error, reason, phase);
  }
}

async function readAndroidDevPrefs(
  device: DeviceInfo,
  packageName: string,
  prefsPath: string,
): Promise<string> {
  const result = await readAndroidAppSandbox(
    device,
    packageName,
    deviceShellArgv('adb', 'shell', ['run-as', packageName, 'cat', prefsPath]),
  );
  if (result.exitCode !== 0) return DEFAULT_ANDROID_PREFS_XML;
  return normalizeAndroidPrefsXml(result.stdout);
}

async function writeAndroidDevPrefs(
  device: DeviceInfo,
  packageName: string,
  files: Array<{ path: string; xml: string }>,
): Promise<void> {
  await assertAndroidAppSandboxAccessible(device, packageName);
  try {
    await writeAndroidDevPrefsFiles(device, packageName, files);
  } catch (error) {
    throw androidRuntimeHintsError(error, packageName, 'write');
  }
}

async function assertAndroidAppSandboxAccessible(
  device: DeviceInfo,
  packageName: string,
): Promise<void> {
  const probeArgs = deviceShellArgv('adb', 'shell', ['run-as', packageName, 'id']);
  try {
    const probeResult = await readAndroidAppSandbox(device, packageName, probeArgs);
    if (probeResult.exitCode === 0) return;
    if (ANDROID_RUN_AS_PRIVILEGE_FAILURE.test(probeResult.stderr)) {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        `Cannot write React Native dev-server preferences for ${packageName}: adb run-as cannot drop privileges on this device`,
        execFailureDetails(probeResult, {
          package: packageName,
          reason: RUNTIME_HINT_WRITE_REASONS.androidRunAsUnavailable.reason,
          hint: ANDROID_RUN_AS_PRIVILEGE_HINT,
        }),
      );
    }
    const { androidAdbResultError } = await loadAndroidMechanics();
    throw androidAdbResultError('adb run-as probe failed', probeResult, { args: probeArgs });
  } catch (error) {
    throw androidRuntimeHintsError(error, packageName, 'probe');
  }
}

async function writeAndroidDevPrefsFiles(
  device: DeviceInfo,
  packageName: string,
  files: Array<{ path: string; xml: string }>,
): Promise<void> {
  await runRuntimeHintsAndroidAdb(
    device,
    deviceShellArgv('adb', 'shell', ['run-as', packageName, 'mkdir', '-p', 'shared_prefs']),
  );
  for (const file of files) {
    await runRuntimeHintsAndroidAdb(
      device,
      deviceShellArgv('adb', 'shell', ['run-as', packageName, 'tee', file.path]),
      { stdin: file.xml.trimEnd() },
    );
  }
}

/** A command timeout is never a denial: the killed process's partial output is not a run-as verdict. */
function isAndroidRunAsDeniedError(error: AppError): boolean {
  const { stdout = '', stderr = '' } = error.details ?? {};
  return !isCommandTimeoutError(error) && isAndroidRunAsDeniedOutput(stdout, stderr);
}

function androidRuntimeHintsError(
  error: unknown,
  packageName: string,
  step: keyof typeof ANDROID_RUNTIME_HINTS_STEPS,
): AppError {
  const appErr = asAppError(error);
  // A cancellation, deadline or other typed error keeps its own message, reason and hint.
  if (appErr.details?.reason) return appErr;
  if (appErr.code !== 'UNKNOWN' && appErr.code !== 'COMMAND_FAILED') return appErr;
  const timedOut = isCommandTimeoutError(appErr);
  const runAsDenied = isAndroidRunAsDeniedError(appErr);
  const { phase, message, reason, hint } = ANDROID_RUNTIME_HINTS_STEPS[step];
  return new AppError(
    'COMMAND_FAILED',
    timedOut
      ? appErr.message
      : runAsDenied
        ? `Failed to access Android app sandbox for ${packageName}`
        : `${message} for ${packageName}`,
    {
      ...(appErr.details ?? {}),
      package: packageName,
      cmd: 'adb',
      reason: runAsDenied ? ANDROID_RUNTIME_HINTS_REASONS.runAsDenied.reason : reason,
      phase,
      hint: runAsDenied ? ANDROID_RUN_AS_HINT : (appErr.details?.hint ?? hint),
    },
    appErr,
  );
}

async function applyIosSimulatorRuntimeHints(
  device: DeviceInfo,
  bundleId: string,
  transport: ResolvedRuntimeTransport,
): Promise<void> {
  await runIosSimulatorRuntimeHintCommand(device, [
    'spawn',
    device.id,
    'defaults',
    'write',
    bundleId,
    IOS_JS_LOCATION_KEY,
    '-string',
    `${transport.host}:${transport.port}`,
  ]);
  await runIosSimulatorRuntimeHintCommand(device, [
    'spawn',
    device.id,
    'defaults',
    'write',
    bundleId,
    IOS_PACKAGER_SCHEME_KEY,
    '-string',
    transport.scheme,
  ]);
}

async function clearIosSimulatorRuntimeHints(device: DeviceInfo, bundleId: string): Promise<void> {
  await runIosSimulatorRuntimeHintCommand(
    device,
    ['spawn', device.id, 'defaults', 'delete', bundleId, IOS_JS_LOCATION_KEY],
    { allowFailure: true },
  );
  await runIosSimulatorRuntimeHintCommand(
    device,
    ['spawn', device.id, 'defaults', 'delete', bundleId, IOS_PACKAGER_SCHEME_KEY],
    { allowFailure: true },
  );
}

/** Apple mechanics stay implementation-lazy until an admitted simulator hint operation runs. */
async function runIosSimulatorRuntimeHintCommand(
  device: DeviceInfo,
  args: string[],
  options?: Readonly<{ allowFailure?: boolean }>,
): Promise<void> {
  const [{ buildSimctlArgsForDevice }, { runXcrun }] = await Promise.all([
    import('@agent-device/platform-apple/simctl'),
    import('@agent-device/platform-apple/tool-provider'),
  ]);
  await runXcrun(buildSimctlArgsForDevice(device, args), options);
}

function normalizeAndroidPrefsXml(xml: string): string {
  const trimmed = xml.trim();
  if (!trimmed.includes('<map') || !trimmed.includes('</map>')) {
    return DEFAULT_ANDROID_PREFS_XML;
  }
  return `${trimmed}\n`;
}

function upsertAndroidStringPref(xml: string, key: string, value: string): string {
  const entry = `  <string name="${escapeXmlTextAndAttribute(key)}">${escapeXmlTextAndAttribute(value)}</string>`;
  return insertAndroidPrefEntry(removeAndroidPrefEntry(xml, key), entry);
}

function upsertAndroidBooleanPref(xml: string, key: string, value: boolean): string {
  const entry = `  <boolean name="${escapeXmlTextAndAttribute(key)}" value="${value ? 'true' : 'false'}" />`;
  return insertAndroidPrefEntry(removeAndroidPrefEntry(xml, key), entry);
}

function insertAndroidPrefEntry(xml: string, entry: string): string {
  const normalized = normalizeAndroidPrefsXml(xml);
  return normalized.replace('</map>', `${entry}\n</map>`);
}

function removeAndroidPrefEntry(xml: string, key: string): string {
  const escapedKey = escapeRegex(key);
  return normalizeAndroidPrefsXml(xml)
    .replace(new RegExp(`^\\s*<string name="${escapedKey}">[\\s\\S]*?<\\/string>\\n?`, 'm'), '')
    .replace(
      new RegExp(`^\\s*<boolean name="${escapedKey}" value="(?:true|false)"\\s*\\/?>\\n?`, 'm'),
      '',
    );
}

async function assertAndroidRuntimePackageName(packageName: string): Promise<void> {
  const { classifyAndroidAppTarget, formatAndroidInstalledPackageRequiredMessage } =
    await loadAndroidMechanics();
  if (classifyAndroidAppTarget(packageName) !== 'binary') return;
  const message = formatAndroidInstalledPackageRequiredMessage(packageName);
  throw new AppError('INVALID_ARGS', message, {
    package: packageName,
    hint: message,
  });
}

function escapeRegex(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

function isAndroidRunAsDeniedOutput(stdout: string, stderr: string): boolean {
  const output = `${stdout}\n${stderr}`.toLowerCase();
  return [
    'run-as: package not debuggable',
    'run-as: package not an application',
    'run-as: permission denied',
    'run-as: package is unknown',
    'run-as: unknown package',
    'is unknown',
    'is not an application',
    'could not set capabilities',
  ].some((pattern) => output.includes(pattern));
}
