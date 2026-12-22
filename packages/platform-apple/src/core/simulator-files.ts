import path from 'node:path';
import {
  copyContainedHostFile,
  ensureHostDirectory,
  makeHostTemporaryDirectory,
  removeHostPath,
} from '@agent-device/host-kit/host-file';
import { resolveAppleToolProvider } from './tool-provider.ts';
import type { AppleSimulatorFileCopy } from './tool-provider-types.ts';

/**
 * Copies a simulator container file through the active host's transport. The transport writes to a
 * private directory, so a failed or cancelled transfer never touches the destination.
 */
export async function copySimulatorFileToHost(request: AppleSimulatorFileCopy): Promise<void> {
  request.signal?.throwIfAborted();
  const directory = await makeHostTemporaryDirectory('agent-device-simulator-file-');
  try {
    const destinationPath = path.join(directory, 'file');
    await resolveAppleToolProvider().simulatorFiles.copyToHost({ ...request, destinationPath });
    await ensureHostDirectory(path.dirname(request.destinationPath));
    request.signal?.throwIfAborted();
    await copyContainedHostFile(directory, 'file', request.destinationPath);
  } finally {
    await removeHostPath(directory);
  }
}
