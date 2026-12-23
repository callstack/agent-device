import type { DevicePin, DevicePinSelector } from './device-pin.ts';
import {
  PLATFORM_SELECTORS,
  isApplePlatform,
  isIosFamily,
  isMacOs,
  isSerialAddressablePlatform,
  matchesPlatformSelector,
  type DeviceInfo,
  type DeviceKind,
  type DeviceTarget,
  type PlatformSelector,
} from '@agent-device/kernel/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

/** The refusals this inventory's own input validation and provider-instance lookup answer with. */
export const DEVICE_INVENTORY_REFUSAL_REASONS = {
  // ADB lists an APKSim instance that must be selected through its native serial.
  apksimAdbEndpoint: { reason: 'android_apksim_adb_endpoint' },
  // A device-pin selector names a platform, device, udid, or serial the request cannot carry.
  invalidDevicePin: { reason: 'invalid_device_pin' },
} as const satisfies ReasonTable<'device inventory'>;

export function apksimAdbEndpointError(): AppError {
  return new AppError(
    'UNSUPPORTED_OPERATION',
    'Use --serial apksim:<instance> instead of the APKSim ADB endpoint.',
    {
      reason: DEVICE_INVENTORY_REFUSAL_REASONS.apksimAdbEndpoint.reason,
      dispatched: 'no',
      field: 'serial',
      retriable: false,
    },
  );
}

export const LOCAL_DEVICE_INVENTORY_PLATFORM_SELECTORS = [
  'android',
  'harmonyos',
  'apple',
  'vega',
  'linux',
] as const;

export type DeviceInventoryRequest = {
  platform?: PlatformSelector;
  target?: DeviceTarget;
  deviceName?: string;
  udid?: string;
  serial?: string;
  leaseId?: string;
  leaseProvider?: string;
  deviceKey?: string;
  clientId?: string;
  iosSimulatorSetPath?: string;
  androidSerialAllowlist?: string[];
  /** Internal local-inventory projection filters; not public command grammar. */
  kind?: DeviceKind;
  booted?: boolean;
  /** Internal target-resolution policy; ordinary inventory leaves this absent and lists all AVDs. */
  androidAvdSelection?: 'running-only' | 'include-stopped';
  /**
   * Lists Android app simulators, whose APKs run on the daemon host. Only the `devices` query of a
   * caller that may use them sets it: a request that selects a device must name one by serial.
   */
  includeAppSimulators?: true;
  /**
   * Set by the sweep over every platform, which lists what it can and drops a platform that fails.
   * An explicit platform request leaves it absent and gets the failure.
   */
  bestEffort?: true;
  /**
   * The device ids a daemon policy allows. App simulator discovery reads and pings no instance
   * outside it.
   */
  appSimulatorAllowlist?: readonly string[];
};

export type ProviderDeviceInventoryRequest = Omit<
  DeviceInventoryRequest,
  'booted' | 'kind' | 'includeAppSimulators' | 'bestEffort' | 'appSimulatorAllowlist'
>;

export function projectProviderDeviceInventoryRequest(
  request: Readonly<DeviceInventoryRequest>,
): ProviderDeviceInventoryRequest {
  const {
    booted: _booted,
    kind: _kind,
    includeAppSimulators: _includeAppSimulators,
    bestEffort: _bestEffort,
    appSimulatorAllowlist: _appSimulatorAllowlist,
    ...providerRequest
  } = request;
  return providerRequest;
}

export type DeviceInventoryGroup = 'android' | 'harmonyos' | 'apple' | 'vega' | 'linux' | 'web';
export type DeviceInventoryGroupCounts = Record<
  DeviceInventoryGroup,
  { available: number; booted: number }
>;

export const WEB_DESKTOP_DEVICE: DeviceInfo = {
  platform: 'web',
  id: 'agent-browser-chrome',
  name: 'Agent Browser Chrome',
  kind: 'device',
  target: 'desktop',
  booted: true,
};

export function countDeviceInventoryByGroup(devices: DeviceInfo[]): DeviceInventoryGroupCounts {
  const counts = emptyDeviceInventoryGroupCounts();
  for (const device of devices) {
    const group = deviceInventoryGroupForDevice(device);
    counts[group].available += 1;
    if (device.booted === true) counts[group].booted += 1;
  }
  return counts;
}

export function filterDeviceInventoryProjection(
  devices: readonly DeviceInfo[],
  request: Pick<DeviceInventoryRequest, 'platform' | 'target' | 'kind' | 'booted'>,
): DeviceInfo[] {
  return devices.filter(
    (device) =>
      matchesPlatformSelector(device, request.platform) &&
      (request.target === undefined || (device.target ?? 'mobile') === request.target) &&
      (request.kind === undefined || device.kind === request.kind) &&
      (request.booted === undefined || device.booted === request.booted),
  );
}

function emptyDeviceInventoryGroupCounts(): DeviceInventoryGroupCounts {
  return {
    android: { available: 0, booted: 0 },
    harmonyos: { available: 0, booted: 0 },
    apple: { available: 0, booted: 0 },
    vega: { available: 0, booted: 0 },
    linux: { available: 0, booted: 0 },
    web: { available: 0, booted: 0 },
  };
}

function deviceInventoryGroupForDevice(device: DeviceInfo): DeviceInventoryGroup {
  if (isIosFamily(device) || isMacOs(device)) return 'apple';
  return device.platform;
}

/**
 * The refusal reasons a host-local device claim can answer with when another owner holds the
 * device. Replay reads them to tell an infrastructure conflict from a script failure.
 */
export const DEVICE_CLAIM_CONFLICT_REASONS = {
  // A live session in another workspace or daemon owns the device, or a failed operation left a
  // claim that its running daemon can still release.
  liveOwner: { reason: 'DEVICE_CLAIM_LIVE_OWNER' },
  // The owner is reclaimable (its process exited, or a newer daemon replaced it, even if the replaced daemon still runs), and its resources still need settling before the claim is released.
  recoveryPending: { reason: 'DEVICE_CLAIM_RECOVERY_PENDING' },
  // A claim exists, but its owner is neither verified live nor reclaimable, for example its PID was reused or its state directory is gone.
  ownerUncertain: { reason: 'DEVICE_CLAIM_OWNER_UNCERTAIN' },
} as const satisfies ReasonTable<'device claims'>;

export type DeviceClaimConflictReason =
  (typeof DEVICE_CLAIM_CONFLICT_REASONS)[keyof typeof DEVICE_CLAIM_CONFLICT_REASONS]['reason'];

const DEVICE_CLAIM_CONFLICT_REASON_VALUES = new Set<string>(
  Object.values(DEVICE_CLAIM_CONFLICT_REASONS).map((row) => row.reason),
);

export function isDeviceClaimConflictReason(value: unknown): value is DeviceClaimConflictReason {
  return typeof value === 'string' && DEVICE_CLAIM_CONFLICT_REASON_VALUES.has(value);
}

export const PROVIDER_INVENTORY_REASONS = {
  // The provider connection has no live instance. Allocate one with open, boot, or leases.allocate.
  instanceUnallocated: { reason: 'provider_instance_unallocated' },
} as const satisfies ReasonTable<'provider inventory'>;

/** A provider connection that has no live instance: none was allocated, or the last one ended. */
export function providerInstanceUnallocatedError(leaseProvider: string): AppError {
  return new AppError('DEVICE_NOT_FOUND', 'The provider connection has no allocated instance.', {
    reason: PROVIDER_INVENTORY_REASONS.instanceUnallocated.reason,
    hint: 'Run boot or open to allocate an instance. SDK callers allocate one with leases.allocate and pass its leaseId.',
    leaseProvider,
  });
}

const DEVICE_PIN_SELECTOR_KEYS = ['platform', 'device', 'udid', 'serial'] as const;

export function parseDevicePinSelector(value: unknown, pinSource: string): DevicePinSelector {
  if (!isPinRecord(value) || Object.keys(value).length === 0) {
    invalidDevicePin(`devicePin in ${pinSource} must be a non-empty selector object.`, pinSource);
  }
  const selector: DevicePinSelector = {};
  for (const [key, raw] of Object.entries(value)) {
    if (
      !DEVICE_PIN_SELECTOR_KEYS.includes(key as keyof DevicePinSelector) ||
      typeof raw !== 'string' ||
      !raw.trim() ||
      (key === 'platform' && !PLATFORM_SELECTORS.includes(raw as PlatformSelector))
    ) {
      invalidDevicePin(`Invalid devicePin.${key} in ${pinSource}.`, pinSource);
    }
    Object.assign(selector, { [key]: raw });
  }
  if (
    (selector.udid && selector.serial) ||
    (selector.platform &&
      ((selector.udid && !isApplePlatform(selector.platform)) ||
        (selector.serial && !isSerialAddressablePlatform(selector.platform))))
  ) {
    invalidDevicePin(`devicePin in ${pinSource} contains incompatible selectors.`, pinSource);
  }
  return selector;
}

export function readDevicePin(value: unknown): DevicePin | undefined {
  if (value === undefined) return undefined;
  const context = 'daemon request metadata';
  if (
    !isPinRecord(value) ||
    Object.keys(value).some((key) => key !== 'selector' && key !== 'source') ||
    !isPinRecord(value.source)
  ) {
    invalidDevicePin('devicePin must contain selector and source objects.', context);
  }
  const { kind, path } = value.source;
  if (
    (kind !== 'user' && kind !== 'project' && kind !== 'explicit') ||
    typeof path !== 'string' ||
    !path.trim() ||
    Object.keys(value.source).some((key) => key !== 'kind' && key !== 'path')
  ) {
    invalidDevicePin('devicePin.source must contain a config kind and non-empty path.', context);
  }
  const pinSource = `${kind === 'project' ? 'project ' : ''}config file ${path}`;
  return { selector: parseDevicePinSelector(value.selector, pinSource), source: { kind, path } };
}

function invalidDevicePin(message: string, pinSource: string): never {
  throw new AppError('INVALID_ARGS', message, {
    reason: DEVICE_INVENTORY_REFUSAL_REASONS.invalidDevicePin.reason,
    pinSource,
  });
}

function isPinRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
