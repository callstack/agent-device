import type { PlatformHost } from 'agent-device/plugins';
import { createVegaCommandRunner, type VegaCommandRunner } from './command-host.ts';
import { createVegaDeviceShell, type VegaDeviceShell } from './device-shell.ts';
import { createVegaToolkitClient, type VegaToolkitClient } from './toolkit-client.ts';

/**
 * Everything the Vega family needs from the machine it runs on, built once from the `PlatformHost`
 * the core hands `setup()`, and shared by inventory, the runtime, the interactor and doctor.
 *
 * It exists so the plugin never reaches for process globals of its own. The package is bundled with
 * its own copy of the host kit, and the request's command scope never enters that copy, so a spawn
 * made through it would run with the daemon's environment and outside the request's exec trace.
 * Going through the host keeps CLI resolution, environment and diagnostics where the core put them.
 */
export type VegaToolbox = Readonly<{
  /** The Vega CLI route: one resolver over the host, one spawn per call. */
  commands: VegaCommandRunner;
  /** The device command route: one open `vda shell` per device, and the `vda` target each device resolved. */
  deviceShell: VegaDeviceShell;
  /** The Automation Toolkit route: JSON-RPC over the port `vda forward` maps to each device. */
  toolkit: VegaToolkitClient;
}>;

export function createVegaToolbox(host: PlatformHost): VegaToolbox {
  const commands = createVegaCommandRunner(host);
  const deviceShell = createVegaDeviceShell({
    commands,
    runVda: async (vda, args, options) =>
      await host.runCommand(vda, [...args], {
        ...(options.allowFailure === undefined ? {} : { allowFailure: options.allowFailure }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.signal ? { signal: options.signal } : {}),
      }),
    openVda: async (vda, args) => await host.openInteractiveCommand(vda, args),
  });
  return Object.freeze({
    commands,
    deviceShell,
    toolkit: createVegaToolkitClient(
      deviceShell,
      async (request) => await host.requestLoopbackHttp(request),
    ),
  });
}
