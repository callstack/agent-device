import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DoctorCheck } from '@agent-device/contracts/observability';
import type { HostDiagnosticsContext } from '@agent-device/contracts/host-diagnostics';
import { firstOutputLine, TOOLCHAIN_TIMEOUT_MS } from '@agent-device/provision-kit/toolchain-probe';
import {
  createVegaToolProvider,
  hasScopedVegaToolProvider,
  resolveVegaToolProvider,
} from './tool-provider.ts';
import type { VegaToolbox } from './toolbox.ts';
import type { VegaToolProvider } from '@agent-device/contracts/vega-tool-provider';

/**
 * The toolchain row `doctor --platform vega` reports. The probe runs over the plugin's own command
 * route, so the version it reads is the CLI the plugin would spawn, and a CLI outside the host `PATH`
 * still answers its own version. A provider the request scoped wins, as it does everywhere else.
 */
export async function vegaToolchainCheck(
  context: HostDiagnosticsContext,
  tools: VegaToolbox,
): Promise<DoctorCheck> {
  const provider: VegaToolProvider = hasScopedVegaToolProvider()
    ? resolveVegaToolProvider()
    : createVegaToolProvider(tools);
  context.signal?.throwIfAborted();
  const available = await provider.isAvailable(context.signal);
  context.signal?.throwIfAborted();
  if (!available) {
    return {
      id: 'toolchain',
      status: 'info',
      summary: 'Vega toolchain: Vega CLI not found.',
      hint: 'Install Vega Developer Tools or ensure ~/vega/bin/vega is executable.',
      command: 'vega --version',
    };
  }

  const version = await provider.version({
    detached: true,
    signal: context.signal,
    allowFailure: true,
    timeoutMs: TOOLCHAIN_TIMEOUT_MS,
  });
  context.signal?.throwIfAborted();
  const inventory = await readLocalVegaInventory(context);
  const versionLine = firstOutputLine(version.stdout);
  const hasRunningVvd = inventory.some(
    (device) =>
      device.platform === 'vega' &&
      device.kind === 'emulator' &&
      device.target === 'tv' &&
      device.booted === true,
  );

  return {
    id: 'toolchain',
    status: version.exitCode === 0 ? 'pass' : 'info',
    summary: versionLine
      ? `Vega toolchain: ${versionLine}; ${hasRunningVvd ? 'VVD running' : 'no running VVD'}.`
      : 'Vega toolchain: CLI found but version check failed.',
    hint: hasRunningVvd ? undefined : 'Start the Vega Virtual Device and retry doctor.',
    evidence: {
      vegaVersion: versionLine ?? null,
      deviceList: vegaInventoryEvidence(inventory),
    },
  };
}

async function readLocalVegaInventory(
  context: HostDiagnosticsContext,
): Promise<readonly DeviceInfo[]> {
  try {
    return await context.listLocalDeviceInventory({ platform: 'vega', target: 'tv' });
  } catch (error) {
    if (context.shouldPropagateInventoryProbeError(error)) throw error;
    return [];
  }
}

function vegaInventoryEvidence(devices: readonly DeviceInfo[]): string | null {
  return devices.map((device) => device.id).join(', ') || null;
}
