import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DoctorCheck } from '@agent-device/contracts/observability';
import type { HostDiagnosticsContext } from '@agent-device/contracts/host-diagnostics';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { firstOutputLine, TOOLCHAIN_TIMEOUT_MS } from '@agent-device/provision-kit/toolchain-probe';
import {
  createLocalVegaCliAdapter,
  createLocalVegaToolProvider,
  hasScopedVegaToolProvider,
  resolveVegaToolProvider,
} from './tool-provider.ts';

export async function vegaToolchainCheck(
  context: HostDiagnosticsContext,
  host: HostEnvironment,
): Promise<DoctorCheck> {
  // Doctor answers for the host `createHostDiagnostics` was composed with: it builds the same
  // host-bound adapter the interactor route binds, so CLI resolution agrees with every other
  // lookup of this runtime (#3794). A test-scoped provider still wins.
  const provider = hasScopedVegaToolProvider()
    ? resolveVegaToolProvider()
    : createLocalVegaToolProvider(createLocalVegaCliAdapter(host));
  if (!(await provider.isAvailable())) {
    return {
      id: 'toolchain',
      status: 'info',
      summary: 'Vega toolchain: Vega CLI not found.',
      hint: 'Install Vega Developer Tools or ensure ~/vega/bin/vega is executable.',
      command: 'vega --version',
    };
  }

  const version = await provider.version({
    allowFailure: true,
    timeoutMs: TOOLCHAIN_TIMEOUT_MS,
  });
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
