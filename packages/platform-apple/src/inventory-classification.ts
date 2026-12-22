import type { AppleOS, DeviceInfo, DeviceTarget } from '@agent-device/kernel/device';
import {
  isCoreDeviceReachable,
  parseDevicectlDevice,
  type DevicectlDevice,
} from './core/devicectl-device.ts';

const APPLE_PRODUCT_TYPE_PATTERN = /^(iphone|ipad|ipod|appletv|realitydevice)/i;
const APPLE_IPAD_PATTERN = /ipad/i;
const APPLE_VISION_PATTERN = /\b(apple vision|vision pro|xros|visionos|realitydevice)\b/i;
// Read from simctl's runtime and device-type identifiers only: a user can name any simulator
// "Apple Watch", and a physical device is never classified as a watch.
const APPLE_WATCH_SIMULATOR_PATTERN = /\bSimRuntime\.watchOS-|\bSimDeviceType\.Apple-Watch-/i;
const APPLE_MOBILE_LABEL_PATTERN = /\b(iphone|ipad|ipod)\b/i;
const APPLE_TV_PRODUCT_TYPE_PATTERN = /^appletv/i;
const APPLE_TV_LABEL_HINTS = ['apple tv', 'appletv', 'tvos'] as const;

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

function devicectlLabels(device: DevicectlDevice): string[] {
  return [device.name ?? '', device.deviceType ?? ''];
}

function resolveAppleTargetFromDevicectlDevice(device: DevicectlDevice): DeviceTarget {
  if (isAppleTvPlatform(normalizeAppleDescriptor(device.platform))) return 'tv';
  if (isAppleTvProductType(device.productType ?? '')) return 'tv';
  return devicectlLabels(device).some(isAppleTvLabel) ? 'tv' : 'mobile';
}

/** devicectl lists simulators too; a record that does not state its reality is a physical device. */
function isSimulatedDevicectlDevice(device: DevicectlDevice): boolean {
  return device.reality !== undefined && device.reality.toLowerCase() !== 'physical';
}

function isSupportedAppleDevicectlDevice(device: DevicectlDevice): boolean {
  const platform = normalizeAppleDescriptor(device.platform);
  if (platform.includes('ios') || isAppleTvPlatform(platform) || isAppleVisionPlatform(platform)) {
    return true;
  }
  if (isAppleProductType(device.productType ?? '')) return true;
  return devicectlLabels(device).some(isAppleTvLabel);
}

export function mapDevicectlAppleDevice(record: unknown): DeviceInfo | null {
  const device = parseDevicectlDevice(record);
  if (isSimulatedDevicectlDevice(device) || !isSupportedAppleDevicectlDevice(device)) return null;
  const id = device.udid ?? device.identifier;
  if (!id) return null;
  const target = resolveAppleTargetFromDevicectlDevice(device);
  return {
    platform: 'apple',
    id,
    name: device.name ?? id,
    kind: 'device',
    target,
    appleOs: resolveAppleOs(target, [device.productType ?? '', ...devicectlLabels(device)]),
    ...(device.marketingName ? { model: device.marketingName } : {}),
    ...(device.osVersion ? { osVersion: device.osVersion } : {}),
    iosPhysicalDeviceBackend: 'coredevice',
    booted: isCoreDeviceReachable(device.tunnelState),
  };
}
