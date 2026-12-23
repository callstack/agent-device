import type {
  DeviceInventoryHostFor,
  PlatformRequestScope,
} from '@agent-device/contracts/platform-runtime-host';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { isRecord } from '@agent-device/kernel/record';
import {
  mapDevicectlAppleDevice,
  resolveAppleOs,
  resolveAppleTargetFromLabel,
} from './inventory-classification.ts';

const IOS_DEVICECTL_LIST_TIMEOUT_MS = 8_000;
const XCTRACE_SECTION_HEADER_PATTERN = /^==\s*(.+?)\s*==$/;
const XCTRACE_DEVICE_LINE_PATTERN =
  /^(?<name>.+?)\s+(?:\[(?<idBracket>[^[\]]+)\]|\((?<osVersion>[^)]+)\)\s+\((?<idParen>[^)]+)\))\s*$/;

export function parseXctracePhysicalAppleDevices(output: string): DeviceInfo[] {
  const devices: DeviceInfo[] = [];
  let section: string | null = null;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sectionMatch = XCTRACE_SECTION_HEADER_PATTERN.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1]?.trim() ?? null;
      continue;
    }
    if (section !== 'Devices') continue;
    const device = parseXctracePhysicalAppleDeviceLine(line);
    if (device) devices.push(device);
  }
  return devices;
}

function parseXctracePhysicalAppleDeviceLine(line: string): DeviceInfo | undefined {
  const groups = XCTRACE_DEVICE_LINE_PATTERN.exec(line)?.groups;
  if (!groups) return undefined;
  const name = groups.name?.trim();
  const id = groups.idBracket?.trim() || groups.idParen?.trim();
  if (!name || !id) return undefined;
  const target = resolveAppleTargetFromLabel(name);
  if (!target) return undefined;
  const osVersion = groups.osVersion?.trim();
  return {
    platform: 'apple',
    id,
    name,
    kind: 'device',
    target,
    appleOs: resolveAppleOs(target, osVersion ? [name, osVersion] : [name]),
    ...(osVersion ? { osVersion } : {}),
    iosPhysicalDeviceBackend: 'xctest',
    booted: true,
  };
}

export async function listPhysicalAppleDevices(
  host: DeviceInventoryHostFor<'apple'>,
  scope: PlatformRequestScope,
): Promise<DeviceInfo[]> {
  const [devicectl, usbmuxUdids] = await Promise.all([
    listPhysicalDevicesFromDevicectl(host, scope),
    readUsbmuxUdids(scope.signal),
  ]);
  const missingFrom = (devices: DeviceInfo[]) =>
    usbmuxUdids?.filter((udid) => !devices.some((device) => device.id === udid));
  if (devicectl.complete && missingFrom(devicectl.devices)?.length === 0) return devicectl.devices;
  const devices = mergeAppleDevices(
    devicectl.devices,
    await listPhysicalDevicesFromXctrace(host, scope),
  );
  for (const udid of missingFrom(devices) ?? []) {
    scope.progress.report({
      phase: 'device_inventory',
      message: `Connected device ${udid} is not listed, because Xcode did not describe it. Unlock it, trust this Mac, then retry.`,
    });
  }
  return devices;
}

/** The devices the XCTest backend can reach, or `undefined` when the local usbmuxd cannot say. */
async function readUsbmuxUdids(signal: AbortSignal): Promise<string[] | undefined> {
  const { hasScopedAppleToolProvider } = await import('./core/tool-provider.ts');
  // A scoped provider's Apple tools may run on another Mac, whose usbmuxd this is not.
  if (hasScopedAppleToolProvider()) return undefined;
  try {
    const { listUsbmuxDeviceUdids } = await import('./core/runner-client.ts');
    return await listUsbmuxDeviceUdids(signal);
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

/** `complete` only when the read succeeded and every record is a device or a known other one. */
async function listPhysicalDevicesFromDevicectl(
  host: DeviceInventoryHostFor<'apple'>,
  scope: PlatformRequestScope,
): Promise<{ devices: DeviceInfo[]; complete: boolean }> {
  const devices: DeviceInfo[] = [];
  let temporaryFile;
  try {
    temporaryFile = await host.files.createTemporaryTextFile({
      prefix: 'agent-device-devicectl-',
      suffix: '.json',
    });
    const result = await host.appleTools.run(
      {
        tool: 'devicectl',
        args: ['list', 'devices', '--json-output', temporaryFile.path],
        allowFailure: true,
        timeoutMs: IOS_DEVICECTL_LIST_TIMEOUT_MS,
      },
      scope.signal,
    );
    if (result.exitCode !== 0) return { devices, complete: false };
    const payload: unknown = JSON.parse(await temporaryFile.readText());
    const list = isRecord(payload) ? payload.result : undefined;
    const records: unknown = isRecord(list) ? list.devices : undefined;
    if (!Array.isArray(records)) return { devices, complete: false };
    let complete = true;
    for (const record of records) {
      try {
        const mapped = isRecord(record) ? mapDevicectlAppleDevice(record) : undefined;
        if (mapped?.kind === 'device') devices.push(mapped.device);
        else complete &&= mapped?.kind === 'other';
      } catch {
        // A mistyped value makes the record unreadable.
        complete = false;
      }
    }
    return { devices, complete };
  } catch {
    scope.signal.throwIfAborted();
    return { devices, complete: false };
  } finally {
    try {
      await temporaryFile?.[Symbol.asyncDispose]();
    } catch {
      // Discovery is best-effort; cleanup failure must not mask an available fallback.
    }
  }
}

async function listPhysicalDevicesFromXctrace(
  host: DeviceInventoryHostFor<'apple'>,
  scope: PlatformRequestScope,
): Promise<DeviceInfo[]> {
  try {
    const result = await host.appleTools.run(
      { tool: 'xctrace', args: ['list', 'devices'], allowFailure: true },
      scope.signal,
    );
    return result.exitCode === 0 ? parseXctracePhysicalAppleDevices(result.stdout) : [];
  } catch {
    scope.signal.throwIfAborted();
    return [];
  }
}

export function mergeAppleDevices(primary: DeviceInfo[], supplemental: DeviceInfo[]): DeviceInfo[] {
  const ids = new Set(primary.map((device) => device.id));
  const merged = [...primary];
  for (const device of supplemental) {
    if (ids.has(device.id)) continue;
    ids.add(device.id);
    merged.push(device);
  }
  return merged;
}
