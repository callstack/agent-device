import {
  readSimctlContainerPath,
  scopeSimctlArgsForDevice,
  simulatorAddressFor,
} from './simctl.ts';
import path from 'node:path';
import { publishWrittenFile } from '@agent-device/host-kit/file';
import {
  copyContainedHostFile,
  copyHostFile,
  ensureHostDirectory,
  hostFileStat,
  readHostDirectory,
  removeHostPath,
} from '@agent-device/host-kit/host-file';
import { AppError } from '@agent-device/kernel/errors';
import { requireExecSuccess } from '@agent-device/host-kit/command';
import { assertSimulatorContainerType } from './app-group-files.ts';
import type {
  AppleSimulatorFileCopy,
  AppleSimctlToolProvider,
  AppleSimulatorContainerRequest,
  AppleSimulatorContainer,
} from './tool-provider-types.ts';

const containerPaths = new Map<string, string>();

export async function copySimulatorFileToHost(
  simctl: AppleSimctlToolProvider,
  request: AppleSimulatorFileCopy,
): Promise<void> {
  request.signal?.throwIfAborted();
  if (path.isAbsolute(request.sourcePath)) {
    await copyFromContainer('', request);
    return;
  }
  const containerType = assertSimulatorContainerType(request.containerType);
  const key = JSON.stringify([
    simulatorAddressFor(request.device),
    request.bundleId,
    containerType,
  ]);
  const cached = containerPaths.get(key);
  if (cached) {
    try {
      await copyFromContainer(cached, request);
      return;
    } catch (error) {
      request.signal?.throwIfAborted();
      const exists = await hostFileStat(cached).then(
        () => true,
        (statError: NodeJS.ErrnoException) => {
          if (statError.code === 'ENOENT') return false;
          throw error;
        },
      );
      if (exists) throw error;
      containerPaths.delete(key);
    }
  }
  const result = await simctl.run(
    scopeSimctlArgsForDevice(request.device, [
      'get_app_container',
      request.device.id,
      request.bundleId,
      containerType,
    ]),
    { timeoutMs: request.timeoutMs, signal: request.signal },
  );
  const containerPath = readSimctlContainerPath(result.stdout);
  if (!containerPath) {
    throw new AppError(
      'COMMAND_FAILED',
      `simctl get_app_container returned no ${containerType} container path`,
    );
  }
  containerPaths.set(key, containerPath);
  await copyFromContainer(containerPath, request);
}

async function copyFromContainer(
  containerPath: string,
  request: AppleSimulatorFileCopy,
): Promise<void> {
  request.signal?.throwIfAborted();
  if (path.isAbsolute(request.sourcePath)) {
    await ensureHostDirectory(path.dirname(request.destinationPath));
    await copyHostFile(request.sourcePath, request.destinationPath);
    return;
  }
  await publishWrittenFile(request.destinationPath, async (temporaryPath) => {
    await copyContainedHostFile(containerPath, request.sourcePath, temporaryPath, {
      signal: request.signal,
    });
  });
}

export async function openSimulatorContainer(
  simctl: AppleSimctlToolProvider,
  request: AppleSimulatorContainerRequest,
): Promise<AppleSimulatorContainer | null> {
  const { device, bundleId, timeoutMs, signal } = request;
  signal?.throwIfAborted();
  const containerType = assertSimulatorContainerType(request.containerType);
  const result = requireExecSuccess(
    await simctl.run(
      scopeSimctlArgsForDevice(device, ['get_app_container', device.id, bundleId, containerType]),
      {
        allowFailure: true,
        timeoutMs,
        signal,
      },
    ),
    `simctl get_app_container failed for ${bundleId}`,
  );
  const containerPath = readSimctlContainerPath(result.stdout);
  if (containerPath === undefined) return null;
  return {
    path: containerPath,
    list: () => readHostDirectory(containerPath),
    remove: (relativePath) => removeHostPath(path.join(containerPath, relativePath)),
    ensureDirectory: (relativePath) => ensureHostDirectory(path.join(containerPath, relativePath)),
  };
}
