import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, requireCommandSuccess } from '@agent-device/kernel/errors';
import type { VegaCommandRunner } from './command-host.ts';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import type { DeviceInventorySource } from '@agent-device/contracts/platform-module';

const DISCOVERY_TIMEOUT_MS = 10_000;
const VVD_SERIAL = 'VirtualDevice';

/**
 * Vega's inventory, answering from the plugin's own command route. The family asks the core for no
 * host: the CLI it resolves comes from the `PlatformHost` its `setup` received (#4862), so discovery
 * and every later command of a request agree on one executable and one environment.
 */
export function createVegaInventory(commands: VegaCommandRunner): DeviceInventorySource {
  return {
    discover: async (_request, scope) => await discoverVegaDevices(commands, scope),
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
  commands: VegaCommandRunner,
  scope: PlatformRequestScope,
): Promise<readonly DeviceInfo[]> {
  const executable = await commands.resolveExecutable(scope.signal);
  if (!executable) {
    throw new AppError('TOOL_MISSING', 'Vega CLI not found in PATH', {
      hint: 'Install Vega Developer Tools, source ~/vega/env, and retry devices.',
    });
  }
  const result = await commands.run(['device', 'list'], {
    detached: true,
    allowFailure: true,
    timeoutMs: DISCOVERY_TIMEOUT_MS,
    signal: scope.signal,
  });
  requireCommandSuccess(result, 'Failed to list Vega devices');
  return parseVegaDeviceList(result.stdout);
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
