import type { DeviceInfo } from '@agent-device/kernel/device';
import { requireExecSuccess } from '@agent-device/host-kit/command';
import { AppError } from '@agent-device/kernel/errors';
import { resolveVegaExecutable } from './vega-executable.ts';
import type {
  DeviceInventoryHostFor,
  HostCommandResult,
  PlatformRequestScope,
} from '@agent-device/contracts/platform-runtime-host';
import type { DeviceInventorySource } from '@agent-device/contracts/platform-module';

const DISCOVERY_TIMEOUT_MS = 10_000;
const VVD_SERIAL = 'VirtualDevice';

export function createVegaInventory(host: DeviceInventoryHostFor<'vega'>): DeviceInventorySource {
  return {
    discover: async (_request, scope) => await discoverVegaDevices(host, scope),
  };
}

/**
 * The Vega Virtual Device is an emulator; any other serial, such as a Fire TV's `<ip>:5555`, is hardware,
 * named by the device serial number the list prints beside it, which stays put when the address changes.
 */
function parseVegaDeviceList(rawOutput: string): DeviceInfo[] {
  return parseListedVegaDevices(rawOutput).map(({ serial, details }) => {
    const isVirtual = isVegaVirtualDevice(serial);
    return {
      platform: 'vega',
      id: isVirtual ? VVD_SERIAL : serial,
      name: isVirtual ? `Vega Virtual Device (${VVD_SERIAL})` : `Vega TV (${details})`,
      kind: isVirtual ? 'emulator' : 'device',
      target: 'tv',
      booted: true,
    };
  });
}

async function discoverVegaDevices(
  host: DeviceInventoryHostFor<'vega'>,
  scope: PlatformRequestScope,
): Promise<readonly DeviceInfo[]> {
  const executable = await resolveVegaExecutableForInventory(host);
  if (!executable) {
    throw new AppError('TOOL_MISSING', 'Vega CLI not found in PATH', {
      hint: 'Install Vega Developer Tools, source ~/vega/env, and retry devices.',
    });
  }
  const result = await host.commands.run(
    {
      executable,
      args: ['device', 'list'],
      allowFailure: true,
      timeoutMs: DISCOVERY_TIMEOUT_MS,
    },
    scope.signal,
  );
  assertCommandSuccess(result);
  return parseVegaDeviceList(result.stdout);
}

async function resolveVegaExecutableForInventory(
  host: DeviceInventoryHostFor<'vega'>,
): Promise<string | undefined> {
  // The one Vega lookup shared with the CLI adapter and doctor: PATH, then the runtime host's
  // home default install (#3794).
  return await resolveVegaExecutable({
    which: (executable) => host.commands.which(executable),
    isExecutableFile: (candidate) => host.files.isExecutable(candidate),
    homeDirectory: host.homeDirectory,
  });
}

function assertCommandSuccess(result: HostCommandResult): void {
  requireExecSuccess(result, 'Failed to list Vega devices');
}

function isVegaVirtualDevice(serial: string): boolean {
  return serial.toLowerCase() === VVD_SERIAL.toLowerCase();
}

/** `vega device list` prints `<serial> : <details>`; a network serial carries its own `:<port>`. */
function parseListedVegaDevices(rawOutput: string): { serial: string; details: string }[] {
  const devices = new Map<string, string>();
  for (const rawLine of rawOutput.split(/\r?\n/)) {
    const match = /^\s*(\S+)\s+:\s+(\S.*)$/.exec(rawLine);
    if (match && !devices.has(match[1]!)) devices.set(match[1]!, match[2]!.trim());
  }
  return [...devices].map(([serial, details]) => ({ serial, details }));
}
