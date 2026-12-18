import {
  assertAndroidHostSerialAvailable,
  isAndroidHostSerialExcluded,
} from './adb-host-serial-exclusion.ts';
import path from 'node:path';
import { apksimInstance, instanceRoot, apksimControl } from './apksim/control.ts';
import { listApksimInstances } from './apksim/instances.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { deviceShellArgv, shellFragment, type ShellWord } from '@agent-device/kernel/device-shell';
import { AppError, asAppError, isRequestCanceledError } from '@agent-device/kernel/errors';
import type {
  DeviceInventoryHostFor,
  HostCommandResult,
  PlatformRequestScope,
} from '@agent-device/contracts/platform-runtime-host';
import type { DeviceInventorySource } from '@agent-device/contracts/platform-module';
import {
  apksimAdbEndpointError,
  filterDeviceInventoryProjection,
  type DeviceInventoryRequest,
} from '@agent-device/contracts/device';
import { androidDiscoveryCommandError, attachAndroidDiscoveryTimeout } from './adb-failure.ts';
import type { AndroidInventoryConfig } from './inventory-config.ts';
import {
  inferAndroidAvdTarget,
  isAndroidEmulatorSerial,
  normalizeAndroidDeviceName,
  parseAndroidAvdList,
  parseAndroidDeviceEntries,
  parseAndroidDeviceProps,
  parseAndroidEmulatorAvdNameOutput,
  androidFeatureListDeclares,
  parseAndroidTargetFromCharacteristics,
  ANDROID_INVENTORY_PROPS,
  type AndroidDeviceEntry,
  type AndroidDeviceProps,
} from './inventory-parsers.ts';

const PROBE_TIMEOUT_MS = 10_000;
// Every property discovery reads, one `getprop` per line in ANDROID_INVENTORY_PROPS order, in one
// adb shell: getprop reads the property area without a binder call, so a busy device answers it.
const DEVICE_PROPS_PROBE = shellFragment(
  ANDROID_INVENTORY_PROPS.map((prop) => `getprop ${prop}`).join('; '),
);
// Fire OS devices declare amazon.hardware.fire_tv and may not declare the AOSP leanback
// features, so TV detection must read it as a TV signal too (Amazon: "Identify Fire TV
// Devices", adb shell pm list features).
const TV_FEATURES = [
  'android.software.leanback',
  'android.software.leanback_only',
  'android.hardware.type.television',
  'amazon.hardware.fire_tv',
] as const;

type AndroidInventoryContext = Readonly<{
  host: DeviceInventoryHostFor<'android'>;
  adb: string;
  emulator?: string;
  /** The serial the request names; its probe failures fail discovery. */
  selectedSerial?: string;
  scope: PlatformRequestScope;
}>;

export function createAndroidInventory(
  host: DeviceInventoryHostFor<'android'>,
  config: AndroidInventoryConfig = { sdkRoots: [] },
): DeviceInventorySource {
  return {
    discover: async (request, scope) => await discoverAndroidDevices(host, config, request, scope),
  };
}

async function discoverAndroidDevices(
  host: DeviceInventoryHostFor<'android'>,
  config: AndroidInventoryConfig,
  request: Readonly<DeviceInventoryRequest>,
  scope: PlatformRequestScope,
): Promise<readonly DeviceInfo[]> {
  const serial = request.serial?.trim();
  const instance = serial && apksimInstance(serial);
  if (serial && instance)
    return await discoverNamedAppSimulator(host, request, scope, { serial, instance });
  if (!wantsAppSimulators(request)) return await discoverAdbDevices(host, config, request, scope);
  const [adb, appSimulators] = await Promise.allSettled([
    discoverAdbDevices(host, config, request, scope),
    listApksimInstances(host.homeDirectory, scope, resolveSerialAllowlist(request, 'apksim')),
  ]);
  if (appSimulators.status === 'rejected') throw appSimulators.reason;
  if (adb.status === 'fulfilled') return [...adb.value, ...appSimulators.value];
  scope.signal.throwIfAborted();
  // App simulators need no ADB. They stay listed without ADB, and when ADB fails in a sweep that
  // drops failed platforms anyway; an explicit Android request gets the ADB failure.
  const shown = filterDeviceInventoryProjection(appSimulators.value, request);
  const code = asAppError(adb.reason).code;
  const keep = request.bestEffort === true || code === 'TOOL_MISSING';
  if (!keep || shown.length === 0 || isRequestCanceledError(adb.reason)) throw adb.reason;
  scope.diagnostics.emit({ level: 'warn', phase: 'android_adb_inventory_failed', data: { code } });
  return shown;
}

async function discoverNamedAppSimulator(
  host: DeviceInventoryHostFor<'android'>,
  request: Readonly<DeviceInventoryRequest>,
  scope: PlatformRequestScope,
  { serial, instance }: { serial: string; instance: string },
): Promise<readonly DeviceInfo[]> {
  if (request.includeAppSimulators) {
    if (!wantsAppSimulators(request)) return [];
    return await listApksimInstances(
      host.homeDirectory,
      scope,
      resolveSerialAllowlist(request, 'apksim'),
    );
  }
  if (request.androidSerialAllowlist && !request.androidSerialAllowlist.includes(serial)) return [];
  apksimControl(instanceRoot(instance));
  if (!(await host.commands.which('android')))
    throw new AppError('TOOL_MISSING', 'Install the Android CLI with apksim support.');
  return [
    {
      platform: 'android',
      id: serial,
      name: instance,
      kind: 'simulator',
      target: 'mobile',
      booted: true,
    },
  ];
}

/** App simulators are mobile simulators, so other targets and kinds never scan for them. */
function wantsAppSimulators(request: Readonly<DeviceInventoryRequest>): boolean {
  return (
    request.includeAppSimulators === true &&
    (request.target ?? 'mobile') === 'mobile' &&
    (request.kind ?? 'simulator') === 'simulator'
  );
}

async function discoverAdbDevices(
  host: DeviceInventoryHostFor<'android'>,
  config: AndroidInventoryConfig,
  request: Readonly<DeviceInventoryRequest>,
  scope: PlatformRequestScope,
): Promise<readonly DeviceInfo[]> {
  await host.toolchains.prepare('android');
  // The ~/Android/Sdk default root exists only when the host names a home; a host with no home
  // discovers from the configured roots and PATH instead of failing the whole inventory.
  const sdkRoots = [
    ...config.sdkRoots,
    ...(host.homeDirectory === undefined ? [] : [path.join(host.homeDirectory, 'Android', 'Sdk')]),
  ];
  const adb = await resolveTool(host, 'adb', sdkRoots, ['platform-tools', 'adb']);
  if (!adb) throw new AppError('TOOL_MISSING', 'adb not found in PATH');
  const emulator = await resolveTool(host, 'emulator', sdkRoots, ['emulator', 'emulator']);
  const context: AndroidInventoryContext = {
    host,
    adb,
    emulator,
    selectedSerial: request.serial?.trim() || undefined,
    scope,
  };
  const allowlist = resolveSerialAllowlist(request, 'adb');
  const entries = await listDeviceEntries(context, allowlist);
  const running = await mapWithConcurrency(
    entries,
    3,
    async (entry) => await probeRunningDevice(context, entry),
  );
  return [
    ...running,
    ...(request.androidAvdSelection === 'running-only'
      ? []
      : await listStoppedAvds(context, running)),
  ];
}

function resolveSerialAllowlist(
  request: Readonly<DeviceInventoryRequest>,
  source: 'adb' | 'apksim',
): ReadonlySet<string> | undefined {
  const selected = request.serial?.trim();
  const lists = [
    selected ? [selected] : undefined,
    request.androidSerialAllowlist,
    source === 'apksim' ? request.appSimulatorAllowlist : undefined,
  ].filter((list) => list !== undefined);
  const [first] = lists;
  return first && new Set(first.filter((serial) => lists.every((list) => list.includes(serial))));
}

async function resolveTool(
  host: DeviceInventoryHostFor<'android'>,
  executable: string,
  sdkRoots: readonly string[],
  relativeSegments: readonly string[],
): Promise<string | undefined> {
  for (const sdkRoot of sdkRoots) {
    const candidate = path.join(sdkRoot, ...relativeSegments);
    if (await host.files.isExecutable(candidate)) return candidate;
  }
  return await host.commands.which(executable);
}

// Keep this optional identity read separate. A failed target probe is fatal for a selected serial.
async function isApksimEndpoint(context: AndroidInventoryContext, serial: string) {
  try {
    const result = await runAdbShell(context, serial, ['getprop', 'ro.droidsim']);
    context.scope.signal.throwIfAborted();
    return result.exitCode === 0 && result.stdout.trim() === '1';
  } catch (error) {
    context.scope.signal.throwIfAborted();
    if (isRequestCanceledError(error)) throw error;
    return false;
  }
}

async function listDeviceEntries(
  context: AndroidInventoryContext,
  allowlist?: ReadonlySet<string>,
): Promise<AndroidDeviceEntry[]> {
  const result = await run(context, context.adb, ['devices', '-l']);
  if (result.exitCode !== 0) {
    throw androidDiscoveryCommandError(
      'Failed to list Android devices',
      result,
      'Verify adb is running and the device appears in `adb devices`.',
    );
  }
  const entries = parseAndroidDeviceEntries(result.stdout);

  const accepted: AndroidDeviceEntry[] = [];
  for (const entry of entries) {
    if (allowlist && !allowlist.has(entry.serial)) continue;
    // A provider's published tunnel belongs to its lease, not to the host.
    if (isAndroidHostSerialExcluded(entry.serial)) {
      if (entry.serial === context.selectedSerial) assertAndroidHostSerialAvailable(entry.serial);
      continue;
    }
    if (entry.rawModel !== 'droidsim' || !(await isApksimEndpoint(context, entry.serial))) {
      accepted.push(entry);
      continue;
    }
    if (entry.serial === context.selectedSerial) throw apksimAdbEndpointError();
  }
  return accepted;
}

/**
 * Two adb shells per running device, run together: the getprop batch and `pm list features`. The
 * feature list stays its own call because a busy device can stall it (#4765), and a stalled
 * feature list must not take the boot state, name, or description with it.
 */
async function probeRunningDevice(
  context: AndroidInventoryContext,
  entry: AndroidDeviceEntry,
): Promise<DeviceInfo> {
  const [propsProbe, featuresProbe] = await Promise.allSettled([
    runAdbShell(context, entry.serial, [DEVICE_PROPS_PROBE]),
    runAdbShell(context, entry.serial, ['pm', 'list', 'features']),
  ]);
  const props = readDeviceProps(propsProbe);
  // The target goes first: it fails discovery on a props probe failure other than a timeout.
  const target = resolveTargetOrUnknown(context, entry.serial, () =>
    resolveTarget(propsProbe, props, featuresProbe),
  );
  const name = await resolveDeviceName(context, entry, props);
  return {
    platform: 'android',
    id: entry.serial,
    name,
    kind: isAndroidEmulatorSerial(entry.serial) ? 'emulator' : 'device',
    target,
    ...(props?.['ro.product.model'] ? { model: props['ro.product.model'] } : {}),
    ...(props?.['ro.build.version.release']
      ? { osVersion: props['ro.build.version.release'] }
      : {}),
    booted: props?.['sys.boot_completed'] === '1',
  };
}

/** The properties a device answered, `{}` when adb exited non-zero, `undefined` when it failed. */
function readDeviceProps(
  probe: PromiseSettledResult<HostCommandResult>,
): AndroidDeviceProps | undefined {
  if (probe.status === 'rejected') return undefined;
  return probe.value.exitCode === 0 ? parseAndroidDeviceProps(probe.value.stdout) : {};
}

async function resolveDeviceName(
  context: AndroidInventoryContext,
  entry: AndroidDeviceEntry,
  props: AndroidDeviceProps | undefined,
): Promise<string> {
  const model = entry.rawModel.replaceAll('_', ' ').trim();
  if (!isAndroidEmulatorSerial(entry.serial)) return model || entry.serial;
  const avdName =
    props?.['ro.boot.qemu.avd_name'] ||
    props?.['persist.sys.avd_name'] ||
    (await readEmulatorConsoleAvdName(context, entry.serial));
  return avdName?.replaceAll('_', ' ') || model || entry.serial;
}

/** Asks the emulator console, for an emulator whose properties name no AVD. */
async function readEmulatorConsoleAvdName(
  context: AndroidInventoryContext,
  serial: string,
): Promise<string | undefined> {
  let result: HostCommandResult;
  try {
    result = await run(context, context.adb, ['-s', serial, 'emu', 'avd', 'name']);
  } catch (error) {
    if (isAdbTimeout(error)) return undefined;
    throw error;
  }
  return result.exitCode === 0 ? parseAndroidEmulatorAvdNameOutput(result.stdout) : undefined;
}

function isAdbTimeout(error: unknown): boolean {
  return asAppError(error).details?.adbFailure === 'timeout';
}

/**
 * A busy device that times out a target probe stays listed with an unknown target, so it cannot
 * fail a request that selects another device. The selected serial and every other failure still
 * fail discovery, so a selected device never runs with a demoted target.
 */
function resolveTargetOrUnknown(
  context: AndroidInventoryContext,
  serial: string,
  resolve: () => 'mobile' | 'tv',
): 'mobile' | 'tv' | undefined {
  try {
    return resolve();
  } catch (error) {
    if (context.scope.signal.aborted || serial === context.selectedSerial || !isAdbTimeout(error)) {
      throw error;
    }
    context.scope.diagnostics.emit({
      level: 'warn',
      phase: 'android_inventory_target_probe_failed',
      data: { serial, adbFailure: 'timeout' },
    });
    return undefined;
  }
}

/**
 * `ro.build.characteristics`, then the feature list. `cmd package has-feature` is not asked: it
 * reads the same PackageManager feature table that `pm list features` prints.
 */
function resolveTarget(
  propsProbe: PromiseSettledResult<HostCommandResult>,
  props: AndroidDeviceProps | undefined,
  featuresProbe: PromiseSettledResult<HostCommandResult>,
): 'mobile' | 'tv' {
  if (propsProbe.status === 'rejected') throw propsProbe.reason;
  const characteristics = props?.['ro.build.characteristics'] ?? '';
  if (parseAndroidTargetFromCharacteristics(characteristics) === 'tv') return 'tv';
  if (featuresProbe.status === 'rejected') throw featuresProbe.reason;
  const features = commandOutput(featuresProbe.value);
  return TV_FEATURES.some((feature) => androidFeatureListDeclares(features, feature))
    ? 'tv'
    : 'mobile';
}

async function listStoppedAvds(
  context: AndroidInventoryContext,
  running: readonly DeviceInfo[],
): Promise<DeviceInfo[]> {
  if (!context.emulator) return [];
  let result: HostCommandResult;
  try {
    result = await run(context, context.emulator, ['-list-avds']);
  } catch (error) {
    if (context.scope.signal.aborted) throw error;
    return [];
  }
  if (result.exitCode !== 0) return [];
  const runningNames = new Set(
    running
      .filter((device) => device.kind === 'emulator')
      .map((device) => normalizeAndroidDeviceName(device.name)),
  );
  return parseAndroidAvdList(result.stdout)
    .filter((name) => !runningNames.has(normalizeAndroidDeviceName(name)))
    .map((name) => ({
      platform: 'android',
      id: name,
      name,
      kind: 'emulator',
      target: inferAndroidAvdTarget(name),
      booted: false,
    }));
}

function adbShellArgv(serial: string, words: readonly ShellWord[]): readonly string[] {
  return deviceShellArgv('adb', 'shell', words, ['-s', serial]);
}

async function runAdbShell(
  context: AndroidInventoryContext,
  serial: string,
  words: readonly ShellWord[],
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<HostCommandResult> {
  return await run(context, context.adb, adbShellArgv(serial, words), timeoutMs);
}

async function run(
  context: AndroidInventoryContext,
  executable: string,
  args: readonly string[],
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<HostCommandResult> {
  try {
    return await context.host.commands.run(
      {
        executable,
        args,
        allowFailure: true,
        timeoutMs,
      },
      context.scope.signal,
    );
  } catch (error) {
    throw attachAndroidDiscoveryTimeout(error);
  }
}

function commandOutput(result: HostCommandResult): string {
  return `${result.stdout}\n${result.stderr}`;
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (next < values.length) {
        const index = next++;
        results[index] = await mapper(values[index]!);
      }
    }),
  );
  return results;
}
