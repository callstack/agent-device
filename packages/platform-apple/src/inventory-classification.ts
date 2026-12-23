import type { AppleOS, DeviceInfo, DeviceTarget } from '@agent-device/kernel/device';
import { completeDevicectlSections, isCoreDeviceReachable } from './core/devicectl-device.ts';

const APPLE_PRODUCT_TYPE_PATTERN = /^(iphone|ipad|ipod|appletv|realitydevice)/i;
const APPLE_IPAD_PATTERN = /ipad/i;
const APPLE_VISION_PATTERN = /\b(apple vision|vision pro|xros|visionos|realitydevice)\b/i;
// Read from simctl's runtime and device-type identifiers only: a user can name any simulator
// "Apple Watch", and a physical device is never classified as a watch.
const APPLE_WATCH_SIMULATOR_PATTERN = /\bSimRuntime\.watchOS-|\bSimDeviceType\.Apple-Watch-/i;
const APPLE_MOBILE_LABEL_PATTERN = /\b(iphone|ipad|ipod)\b/i;
const APPLE_TV_PRODUCT_TYPE_PATTERN = /^appletv/i;
const APPLE_TV_LABEL_HINTS = ['apple tv', 'appletv', 'tvos'] as const;

export type DevicectlAppleDevice = {
  identifier?: string;
  name?: string;
  hardwareProperties?: {
    platform?: string;
    udid?: string;
    productType?: string;
    marketingName?: string;
    reality?: string;
  };
  deviceProperties?: {
    name?: string;
    productType?: string;
    deviceType?: string;
    osVersionNumber?: string;
  };
  connectionProperties?: { tunnelState?: string };
  properties?: unknown;
};

function normalizeAppleDescriptor(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function isAppleTvPlatform(platform: string): boolean {
  return platform.includes('tvos');
}

function isAppleVisionPlatform(platform: string): boolean {
  return platform.includes('xros') || platform.includes('visionos');
}

export function resolveAppleTargetFromRuntime(runtime: string): DeviceTarget {
  return isAppleTvPlatform(normalizeAppleDescriptor(runtime)) ? 'tv' : 'mobile';
}

export function isSupportedAppleRuntime(runtime: string): boolean {
  const normalized = normalizeAppleDescriptor(runtime);
  return (
    normalized.includes('ios') ||
    normalized.includes('tvos') ||
    normalized.includes('xros') ||
    normalized.includes('visionos') ||
    normalized.includes('watchos')
  );
}

function isAppleTvLabel(value: string): boolean {
  const normalized = normalizeAppleDescriptor(value);
  return APPLE_TV_LABEL_HINTS.some((hint) => normalized.includes(hint));
}

function isAppleMobileLabel(value: string): boolean {
  return APPLE_MOBILE_LABEL_PATTERN.test(value.trim());
}

export function resolveAppleTargetFromLabel(value: string): DeviceTarget | null {
  if (isAppleTvLabel(value)) return 'tv';
  if (isAppleMobileLabel(value) || APPLE_VISION_PATTERN.test(value)) return 'mobile';
  return null;
}

export function resolveAppleOs(target: DeviceTarget, descriptors: string[]): AppleOS {
  if (target === 'tv') return 'tvos';
  if (descriptors.some((descriptor) => APPLE_VISION_PATTERN.test(descriptor))) return 'visionos';
  if (descriptors.some((descriptor) => APPLE_WATCH_SIMULATOR_PATTERN.test(descriptor)))
    return 'watchos';
  if (descriptors.some((descriptor) => APPLE_IPAD_PATTERN.test(descriptor))) return 'ipados';
  return 'ios';
}

export function isAppleProductType(productType: string): boolean {
  return APPLE_PRODUCT_TYPE_PATTERN.test(productType.trim());
}

function isAppleTvProductType(productType: string): boolean {
  return APPLE_TV_PRODUCT_TYPE_PATTERN.test(productType.trim());
}

function devicectlLabels(device: DevicectlAppleDevice): string[] {
  return [
    device.name ?? '',
    device.deviceProperties?.name ?? '',
    device.deviceProperties?.deviceType ?? '',
  ];
}

function devicectlProductType(device: DevicectlAppleDevice): string {
  return device.hardwareProperties?.productType ?? device.deviceProperties?.productType ?? '';
}

export function resolveAppleTargetFromDevicectlDevice(device: DevicectlAppleDevice): DeviceTarget {
  const platform = normalizeAppleDescriptor(device.hardwareProperties?.platform);
  if (isAppleTvPlatform(platform)) return 'tv';
  const productType = devicectlProductType(device);
  if (isAppleTvProductType(productType)) return 'tv';
  return devicectlLabels(device).some(isAppleTvLabel) ? 'tv' : 'mobile';
}

export function isSupportedAppleDevicectlDevice(device: DevicectlAppleDevice): boolean {
  const platform = normalizeAppleDescriptor(device.hardwareProperties?.platform);
  if (platform.includes('ios') || isAppleTvPlatform(platform) || isAppleVisionPlatform(platform)) {
    return true;
  }
  if (isAppleProductType(devicectlProductType(device))) return true;
  if (resolveAppleTargetFromLabel(device.deviceProperties?.deviceType ?? '')) return true;
  return devicectlLabels(device).some(isAppleTvLabel);
}

/** `other` is a device discovery leaves out on purpose; `unknown` may be a phone it cannot read. */
type DevicectlRecordResult =
  | { kind: 'device'; device: DeviceInfo }
  | { kind: 'other' }
  | { kind: 'unknown' };

export function mapDevicectlAppleDevice(record: DevicectlAppleDevice): DevicectlRecordResult {
  const device = completeDevicectlSections(record);
  // devicectl lists simulators too. An unknown reality still counts as a physical device.
  const simulated = device.hardwareProperties?.reality === 'simulated';
  if (simulated || !isSupportedAppleDevicectlDevice(device)) {
    return { kind: device.hardwareProperties?.platform ? 'other' : 'unknown' };
  }
  const id = device.hardwareProperties?.udid ?? device.identifier ?? '';
  const name = device.name ?? device.deviceProperties?.name ?? id;
  if (!id || typeof id !== 'string') return { kind: 'unknown' };
  const target = resolveAppleTargetFromDevicectlDevice(device);
  const model = device.hardwareProperties?.marketingName?.trim();
  const osVersion = device.deviceProperties?.osVersionNumber?.trim();
  return {
    kind: 'device',
    device: {
      platform: 'apple',
      id,
      name,
      kind: 'device',
      target,
      appleOs: resolveAppleOs(target, [devicectlProductType(device), ...devicectlLabels(device)]),
      ...(model ? { model } : {}),
      ...(osVersion ? { osVersion } : {}),
      iosPhysicalDeviceBackend: 'coredevice',
      booted: isCoreDeviceReachable(device.connectionProperties?.tunnelState),
    },
  };
}
