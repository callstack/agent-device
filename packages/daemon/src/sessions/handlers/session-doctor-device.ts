import { nextTick } from 'node:process';
import { buildDeviceInventoryRequestFromFlags } from '@agent-device/device-selection/dispatch-resolve';
import {
  listLocalDeviceInventory,
  readDeviceInventory,
} from '@agent-device/device-selection/device-inventory-context';
import type { EnvMap } from '@agent-device/kernel/source-value';
import {
  countDeviceInventoryByGroup,
  LOCAL_DEVICE_INVENTORY_PLATFORM_SELECTORS,
  type DeviceInventoryGroup,
  type DeviceInventoryRequest,
} from '@agent-device/contracts/device';
import {
  isIosFamily,
  matchesDeviceSelector,
  publicPlatformString,
  type DeviceInfo,
  type DeviceTarget,
  type PlatformSelector,
  type PublicPlatform,
} from '@agent-device/kernel/device';
import {
  AppError,
  isRequestCanceledError,
  normalizeError,
  PLUGIN_INSTALLATION_REASONS,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import type { SessionState } from '../../core/session-state.ts';
import type { DoctorCheck } from '@agent-device/contracts/observability';
import type { DeviceInventoryDiscovery } from '@agent-device/contracts/platform-module';
import { appendDoctorCheck } from './session-doctor-output.ts';
import type { DoctorDeadline } from './session-doctor-deadline.ts';

export type DoctorDeviceInventory = {
  devices: DeviceInfo[];
  /** The devices this host discovered itself; a provider-reported device is not on this host. */
  hostDevices: DeviceInfo[];
  platform?: PlatformSelector;
  target?: DeviceTarget;
};

type DoctorInventoryFailure = {
  platform: PlatformSelector;
  message: string;
  hint?: string;
  code?: string;
  reason?: string;
};

const DOCTOR_INVENTORY_REASONS = {
  // A platform's device inventory had not answered by the doctor request's result deadline. Doctor
  // stopped that read and reported the other platforms.
  deadlineExceeded: { reason: 'doctor_inventory_deadline_exceeded' },
} as const satisfies ReasonTable<'doctor'>;

export async function appendDeviceInventoryCheck(
  checks: DoctorCheck[],
  req: DaemonRequest,
  session: SessionState | undefined,
  env: EnvMap,
  deadline: DoctorDeadline,
): Promise<DoctorDeviceInventory | undefined> {
  const selector = deviceInventorySelector(req, session, env);
  try {
    const inventory = await readDoctorDeviceInventory(selector, deadline);
    const devices = filterInventoryForSelector(inventory.devices, selector);
    appendDoctorCheck(checks, {
      id: 'device',
      status: devices.length === 0 ? 'fail' : 'pass',
      summary: deviceInventorySummary(devices, selector, inventory.failures),
      hint: devices.length === 0 ? deviceInventoryFailureHint(inventory.failures) : undefined,
      command: devices.length === 0 ? deviceInventoryCommand(selector) : undefined,
      evidence: deviceInventoryEvidence(devices, inventory.failures),
    });
    // Every failure warns beside matching devices. A deadline warns even with none, because it
    // names the platform that was still reading.
    appendInventoryFailureChecks(
      checks,
      devices.length > 0 ? inventory.failures : inventory.failures.filter(isDeadlineFailure),
    );
    return {
      devices,
      hostDevices: devices.filter((device) => inventory.hostDevices.includes(device)),
      platform: selector.platform,
      target: selector.target,
    };
  } catch (error) {
    deadline.throwIfCanceled();
    const normalized = normalizeError(error);
    appendDoctorCheck(checks, {
      id: 'device',
      status: 'fail',
      summary: normalized.message,
      hint: normalized.hint,
      command: 'agent-device devices',
      evidence: { code: normalized.code, details: normalized.details },
    });
    return { devices: [], hostDevices: [], platform: selector.platform, target: selector.target };
  }
}

/** The phone doctor means: the only booted device, or the only matching device when none is booted. */
export function resolveSolePhysicalIosDoctorDevice(
  inventory: DoctorDeviceInventory | undefined,
): DeviceInfo | undefined {
  if (!inventory) return undefined;
  const booted = inventory.devices.filter((device) => device.booted === true);
  const [candidate, ...others] = booted.length > 0 ? booted : inventory.devices;
  if (others.length > 0) return undefined;
  return candidate && isIosFamily(candidate) && candidate.kind === 'device' ? candidate : undefined;
}

export function resolveDoctorDeviceForAppCheck(
  checks: DoctorCheck[],
  inventory: DoctorDeviceInventory | undefined,
  targetApp: string | undefined,
): DeviceInfo | undefined {
  if (!targetApp || !inventory) return undefined;
  const booted = inventory.devices.filter((device) => device.booted === true);
  if (booted.length === 1) return booted[0];

  appendDoctorCheck(checks, {
    id: 'target-app-device',
    status: 'fail',
    summary:
      booted.length === 0
        ? 'Target app check needs one booted device; none matched.'
        : `Target app check needs one booted device; ${booted.length} matched.`,
    hint:
      booted.length === 0
        ? 'Boot a device, or adjust --platform/--target/--device/--udid/--serial.'
        : 'Pass --platform/--target/--device/--udid/--serial so doctor checks the intended device.',
    command: inventory.platform
      ? `agent-device devices --platform ${inventory.platform}`
      : 'agent-device devices',
    evidence: {
      targetApp,
      booted: booted.map((device) => ({
        // approach (b): emit the PUBLIC leaf platform (ios/macos), never the internal `apple`.
        platform: publicPlatformString(device),
        id: device.id,
        name: device.name,
      })),
    },
  });
  return undefined;
}

function deviceInventorySelector(
  req: DaemonRequest,
  session: SessionState | undefined,
  env: EnvMap,
) {
  const flags = req.flags ?? {};
  return buildDeviceInventoryRequestFromFlags(
    {
      platform: flags.platform ?? session?.device.platform,
      target: flags.target ?? session?.device.target,
      device: flags.device,
      udid: flags.udid,
      serial: flags.serial,
      iosSimulatorDeviceSet: flags.iosSimulatorDeviceSet,
      androidDeviceAllowlist: flags.androidDeviceAllowlist,
    },
    env,
  );
}

function filterInventoryForSelector(
  devices: DeviceInfo[],
  selector: DeviceInventoryRequest,
): DeviceInfo[] {
  return devices.filter((device) =>
    matchesDeviceSelector(device, selector, { includeExplicitSelectors: true }),
  );
}

/**
 * Reads each platform's inventory until the doctor deadline. A cold host tool, such as the first
 * `simctl` call while CoreSimulator starts, can take longer than the client waits. A read still
 * running at the deadline is stopped and reported as a typed failure, so the client gets the checks
 * instead of a transport timeout. A scoped read's other errors keep their own failing device row.
 */
async function readDoctorDeviceInventory(
  selector: DeviceInventoryRequest,
  deadline: DoctorDeadline,
): Promise<{
  devices: DeviceInfo[];
  hostDevices: DeviceInfo[];
  failures: DoctorInventoryFailure[];
}> {
  const platforms = selector.platform
    ? [selector.platform]
    : LOCAL_DEVICE_INVENTORY_PLATFORM_SELECTORS;
  // Each platform spawns its own tooling, so the reads overlap. Results fold in selector order.
  const settled = await Promise.allSettled(
    platforms.map(
      async (platform) => await readInventoryUntil({ ...selector, platform }, deadline),
    ),
  );
  deadline.throwIfCanceled();
  const discoveries: DeviceInventoryDiscovery[] = [];
  const failures: DoctorInventoryFailure[] = [];
  settled.forEach((result, index) => {
    const platform = platforms[index]!;
    if (result.status === 'fulfilled') {
      discoveries.push(result.value);
    } else if (isDoctorInventoryDeadlineError(result.reason)) {
      failures.push(inventoryFailure(platform, result.reason));
    } else if (selector.platform) {
      throw result.reason;
    } else if (!isFamilyNotInstalledFailure(result.reason)) {
      failures.push(inventoryFailure(platform, result.reason));
    }
  });
  return { ...combineDiscoveries(discoveries), failures };
}

// An optional family the user did not install is a choice, not a broken device read: the unscoped
// sweep leaves it out, exactly as unscoped `devices` skips it. A family the caller named keeps its
// typed outcome, because that read is the single explicit request above.
function isFamilyNotInstalledFailure(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.reason === PLUGIN_INSTALLATION_REASONS.notInstalled.reason &&
    typeof error.details.family === 'string'
  );
}

async function readInventoryUntil(
  request: DeviceInventoryRequest,
  deadline: DoctorDeadline,
): Promise<DeviceInventoryDiscovery> {
  let failure: { error: unknown } | undefined;
  const outcome = await deadline.within((signal) => {
    const read = readDeviceInventory(request, signal);
    void read.catch((error: unknown) => {
      failure = { error };
    });
    return read;
  });
  if (outcome.kind === 'settled') return outcome.value;
  // Let queued rejections unwind through the gateway, but never wait for another I/O turn.
  await new Promise<void>((resolve) => nextTick(resolve));
  if (failure) {
    const { error } = failure;
    const stopped =
      error === deadline.signal.reason ||
      isRequestCanceledError(error) ||
      (error instanceof Error && error.cause === deadline.signal.reason);
    if (!stopped) throw error;
  }
  throw inventoryDeadlineError(deadline.atMs);
}

function inventoryDeadlineError(deadlineMs: number | undefined): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'Device inventory did not answer before the doctor result deadline',
    {
      reason: DOCTOR_INVENTORY_REASONS.deadlineExceeded.reason,
      ...(deadlineMs === undefined ? {} : { deadlineAt: new Date(deadlineMs).toISOString() }),
      hint: 'A host tool can take a minute on its first call, for example while the simulator service starts. Run doctor again, or run devices with --platform to wait for that inventory.',
    },
  );
}

export function isDoctorInventoryDeadlineError(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.reason === DOCTOR_INVENTORY_REASONS.deadlineExceeded.reason
  );
}

function isDeadlineFailure(failure: DoctorInventoryFailure): boolean {
  return failure.reason === DOCTOR_INVENTORY_REASONS.deadlineExceeded.reason;
}

/**
 * The local inventory a host diagnostic reads during doctor, such as the Vega toolchain check. Each
 * read runs under the doctor deadline. A read still running when doctor answers gets the same
 * per-platform warning as the device sweep.
 */
export function createDoctorLocalInventory(deadline: DoctorDeadline) {
  const reading = new Set<Readonly<{ platform: PlatformSelector }>>();
  return Object.freeze({
    list: async (
      query: Readonly<{ platform: PlatformSelector; target?: DeviceTarget }>,
    ): Promise<readonly DeviceInfo[]> => {
      const read = { platform: query.platform };
      reading.add(read);
      try {
        const outcome = await deadline.within(
          async (signal) => await listLocalDeviceInventory({ ...query }, signal),
        );
        if (outcome.kind === 'settled') {
          reading.delete(read);
          return outcome.value;
        }
      } catch (error) {
        if (!deadline.spent()) reading.delete(read);
        throw error;
      }
      throw inventoryDeadlineError(deadline.atMs);
    },
    appendLateWarnings: (checks: DoctorCheck[]): void => {
      if (!deadline.spent()) return;
      for (const platform of new Set([...reading].map((read) => read.platform))) {
        if (checks.some((check) => check.id === `device-${platform}`)) continue;
        appendDoctorCheck(
          checks,
          inventoryFailureCheck(inventoryFailure(platform, inventoryDeadlineError(deadline.atMs))),
        );
      }
    },
  });
}

function combineDiscoveries(discoveries: readonly DeviceInventoryDiscovery[]): {
  devices: DeviceInfo[];
  hostDevices: DeviceInfo[];
} {
  return {
    devices: discoveries.flatMap((discovery) => discovery.devices),
    hostDevices: discoveries.flatMap((discovery) =>
      discovery.source === 'local' ? discovery.devices : [],
    ),
  };
}

function appendInventoryFailureChecks(
  checks: DoctorCheck[],
  failures: DoctorInventoryFailure[],
): void {
  for (const failure of failures) {
    appendDoctorCheck(checks, inventoryFailureCheck(failure));
  }
}

function inventoryFailureCheck(failure: DoctorInventoryFailure): DoctorCheck {
  return {
    id: `device-${failure.platform}`,
    status: 'warn',
    summary: `${platformLabel(failure.platform)} device inventory could not be read: ${failure.message}`,
    hint:
      failure.hint ??
      `Check the ${platformLabel(failure.platform)} toolchain, or scope with --platform to skip it.`,
    evidence: {
      platform: failure.platform,
      code: failure.code,
      ...(failure.reason ? { reason: failure.reason } : {}),
    },
  };
}

function inventoryFailure(platform: PlatformSelector, error: unknown): DoctorInventoryFailure {
  const normalized = normalizeError(error);
  return {
    platform,
    message: normalized.message,
    hint: normalized.hint,
    code: normalized.code,
    // Only the deadline adds a reason; every other failure keeps its earlier shape.
    ...(isDoctorInventoryDeadlineError(error)
      ? { reason: DOCTOR_INVENTORY_REASONS.deadlineExceeded.reason }
      : {}),
  };
}

function deviceInventorySummary(
  devices: DeviceInfo[],
  selector: Pick<DeviceInventoryRequest, 'platform' | 'target'>,
  failures: DoctorInventoryFailure[],
): string {
  if (devices.length === 0) {
    if (failures.length > 0) {
      return `No ${deviceInventoryLabel(selector)} devices found; ${inventoryFailureSummary(failures)}.`;
    }
    return `No ${deviceInventoryLabel(selector)} devices found.`;
  }
  const booted = devices.filter((device) => device.booted === true).length;
  const summary = `${devices.length} ${deviceInventoryLabel(selector)} ${plural(
    devices.length,
    'device',
  )} available; ${booted} booted`;
  const platformBreakdown = deviceInventorySummaryBreakdown(devices, selector);
  return platformBreakdown ? `${summary} (${platformBreakdown}).` : `${summary}.`;
}

function deviceInventoryLabel(
  selector: Pick<DeviceInventoryRequest, 'platform' | 'target'>,
): string {
  const platform = selector.platform ? platformLabel(selector.platform) : 'local';
  return selector.target ? `${platform} ${selector.target}` : platform;
}

function inventoryFailureSummary(failures: DoctorInventoryFailure[]): string {
  return failures
    .slice(0, 2)
    .map((failure) => `${platformLabel(failure.platform)} inventory failed: ${failure.message}`)
    .join('; ');
}

function deviceInventoryFailureHint(failures: DoctorInventoryFailure[]): string {
  return (
    failures.find((failure) => failure.hint)?.hint ??
    'Start or create a simulator/emulator, connect a device, or adjust --platform/--target/--device selectors.'
  );
}

function deviceInventorySummaryBreakdown(
  devices: DeviceInfo[],
  selector: Pick<DeviceInventoryRequest, 'platform' | 'target'>,
): string | undefined {
  if (selector.platform || selector.target) return undefined;
  const groups = countDeviceInventoryByGroup(devices);
  const labels = deviceInventoryGroupLabels();
  return (['android', 'harmonyos', 'apple', 'vega', 'linux', 'web'] as const)
    .flatMap((group) => {
      const entry = groups[group];
      return entry.available > 0
        ? [`${labels[group]} ${entry.available} available, ${entry.booted} booted`]
        : [];
    })
    .join('; ');
}

function deviceInventoryGroupLabels(): Record<DeviceInventoryGroup, string> {
  return {
    android: 'Android',
    harmonyos: 'HarmonyOS',
    apple: 'Apple',
    vega: 'Vega',
    linux: 'Linux',
    web: 'web',
  };
}

function platformLabel(platform: PlatformSelector): string {
  if (platform === 'ios') return 'iOS';
  if (platform === 'macos') return 'macOS';
  if (platform === 'android') return 'Android';
  if (platform === 'harmonyos') return 'HarmonyOS';
  if (platform === 'vega') return 'Vega';
  if (platform === 'linux') return 'Linux';
  if (platform === 'web') return 'web';
  return 'Apple';
}

function plural(count: number, singular: string): string {
  return count === 1 ? singular : `${singular}s`;
}

function deviceInventoryCommand(selector: Pick<DeviceInventoryRequest, 'platform'>): string {
  return selector.platform
    ? `agent-device devices --platform ${selector.platform}`
    : 'agent-device devices';
}

function deviceInventoryEvidence(
  devices: DeviceInfo[],
  failures: DoctorInventoryFailure[],
): Record<string, unknown> {
  // Key by the PUBLIC leaf platform (ios/macos/android/...), never the internal
  // collapsed `apple`, so the doctor breakdown stays a machine-stable output and
  // Apple devices split into ios vs macos.
  const byPlatform = new Map<PublicPlatform, { available: number; booted: number }>();
  for (const device of devices) {
    const key = publicPlatformString(device);
    const entry = byPlatform.get(key) ?? { available: 0, booted: 0 };
    entry.available += 1;
    if (device.booted === true) entry.booted += 1;
    byPlatform.set(key, entry);
  }
  return {
    available: devices.length,
    booted: devices.filter((device) => device.booted === true).length,
    byPlatform: Object.fromEntries(
      [...byPlatform.entries()].sort(([a], [b]) => a.localeCompare(b)),
    ),
    ...(failures.length > 0 ? { failures } : {}),
  };
}
