/**
 * Where each string fact sits in a devicectl device record, most current location first. Releases
 * that ship `properties` fill it in unevenly, so every field falls back on its own.
 */
const STRING_FIELD_PATHS = {
  identifier: ['identifier'],
  udid: ['properties.hardware.udid', 'hardwareProperties.udid'],
  name: ['properties.state.name', 'name', 'deviceProperties.name'],
  platform: ['properties.hardware.platform', 'hardwareProperties.platform'],
  productType: [
    'properties.hardware.productType',
    'hardwareProperties.productType',
    'deviceProperties.productType',
  ],
  reality: ['properties.hardware.reality', 'hardwareProperties.reality'],
  deviceType: [
    'properties.hardware.deviceType',
    'hardwareProperties.deviceType',
    'deviceProperties.deviceType',
  ],
  marketingName: ['properties.hardware.marketingName', 'hardwareProperties.marketingName'],
  osVersion: [
    'properties.software.osVersionNumber.stringValue',
    'deviceProperties.osVersionNumber',
  ],
  transportType: ['properties.connection.transportType', 'connectionProperties.transportType'],
  tunnelState: ['properties.connection.state', 'connectionProperties.tunnelState'],
  tunnelIp: ['properties.connection.tunnelIPAddressString', 'connectionProperties.tunnelIPAddress'],
  bootState: ['properties.state.bootState', 'deviceProperties.bootState'],
} as const satisfies Record<string, readonly string[]>;

type DevicectlStringField = keyof typeof STRING_FIELD_PATHS;

/** What one devicectl device record reports. A field the record does not carry stays absent. */
export type DevicectlDevice = { [Field in DevicectlStringField]?: string } & {
  /** `enabled` or `disabled`, or whatever else CoreDevice calls the state. */
  developerModeStatus?: string;
  /** `properties` has no counterpart, so a record without the legacy section leaves this unknown. */
  developerDiskImageServicesAvailable?: boolean;
};

/** Reads one device record of `devicectl list devices` or `devicectl device info details`. */
export function parseDevicectlDevice(record: unknown): DevicectlDevice {
  const device: DevicectlDevice = {};
  for (const field of Object.keys(STRING_FIELD_PATHS) as DevicectlStringField[]) {
    for (const path of STRING_FIELD_PATHS[field]) {
      const value = readText(readPath(record, path));
      if (value === undefined) continue;
      device[field] = value;
      break;
    }
  }
  const developerModeStatus =
    readEnumCase(readPath(record, 'properties.state.developerModeStatus')) ??
    readText(readPath(record, 'deviceProperties.developerModeStatus'));
  if (developerModeStatus !== undefined) device.developerModeStatus = developerModeStatus;
  const diskImage = readPath(record, 'deviceProperties.ddiServicesAvailable');
  if (typeof diskImage === 'boolean') device.developerDiskImageServicesAvailable = diskImage;
  return device;
}

function readPath(record: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((value, key) => (value as Record<string, unknown> | null)?.[key], record);
}

function readText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** `properties` spells an enum as its case name around that case's values: `{ enabled: { mode: 1 } }`. */
function readEnumCase(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const [only, ...others] = Object.entries(value);
  if (!only || others.length > 0) return undefined;
  const [name, payload] = only;
  return typeof payload === 'object' && payload !== null ? name : undefined;
}

/** CoreDevice opens a tunnel on demand, so only `unavailable` means it cannot reach the device. */
export function isCoreDeviceReachable(tunnelState: string | undefined): boolean {
  return tunnelState?.toLowerCase() !== 'unavailable';
}
