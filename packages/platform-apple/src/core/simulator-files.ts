import type { DeviceInfo } from '@agent-device/kernel/device';
import type { SimulatorAppGroupFileCopyRequest } from './app-group-files.ts';
import { resolveAppleToolProvider } from './tool-provider.ts';
import type { AppleSimulatorFileCopy } from './tool-provider-types.ts';

/** Copies a simulator container file through the active host's transport. */
export async function copySimulatorFileToHost(request: AppleSimulatorFileCopy): Promise<void> {
  request.signal?.throwIfAborted();
  await resolveAppleToolProvider().simulatorFiles.copyToHost(request);
}

/** Resolves an iOS simulator App Group container via `simctl` and copies a contained file out. */
export async function copySimulatorAppGroupFile(
  device: DeviceInfo,
  request: SimulatorAppGroupFileCopyRequest,
): Promise<void> {
  request.signal?.throwIfAborted();
  const { copySimulatorAppGroupFileToHost } = await import('./local-simulator-files.ts');
  await copySimulatorAppGroupFileToHost(resolveAppleToolProvider().simctl, device, request);
}
