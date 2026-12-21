import path from 'node:path';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { AppError } from '@agent-device/kernel/errors';
import { execFailureDetails } from '@agent-device/host-kit/command';
import { ensureHostDirectory } from '@agent-device/host-kit/host-file';
import { Deadline } from '@agent-device/host-kit/retry';
import type { AppGroupFileCopyRequest } from './app-group-files.ts';
import { IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS } from './config.ts';
import { IOS_DEVICECTL_DEFAULT_HINT, resolveIosDevicectlHint } from './devicectl.ts';
import { runXcrun } from './tool-provider.ts';

export async function copyCoreDeviceAppGroupFile(
  device: DeviceInfo,
  request: AppGroupFileCopyRequest,
): Promise<void> {
  request.signal?.throwIfAborted();
  const { normalizeAppGroupRemotePath, requireAppGroupOutPath, validateAppGroupId } =
    await import('./app-group-files.ts');
  const appGroup = validateAppGroupId(request.appGroup);
  const remotePath = normalizeAppGroupRemotePath(request.remotePath);
  const outPath = requireAppGroupOutPath(request.outPath);
  const timeoutMs = request.timeoutMs ?? IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS;
  const deadline = Deadline.fromTimeoutMs(timeoutMs);
  const copyTimeoutMs = resolveCopyTimeoutMs(deadline, timeoutMs, 'app group file copy');
  await ensureHostDirectory(path.dirname(outPath));
  request.signal?.throwIfAborted();
  const args: ['devicectl', ...string[]] = [
    'devicectl',
    'device',
    'copy',
    'from',
    '--device',
    device.id,
    '--domain-type',
    'appGroupDataContainer',
    '--domain-identifier',
    appGroup,
    '--source',
    remotePath,
    '--destination',
    outPath,
  ];
  const copyResult = await runXcrun(args, {
    allowFailure: true,
    timeoutMs: copyTimeoutMs,
    signal: request.signal,
  });
  if (copyResult.exitCode === 0) return;

  const copyError =
    copyResult.stderr.trim() ||
    copyResult.stdout.trim() ||
    `devicectl exited with code ${copyResult.exitCode}`;
  throw new AppError(
    'COMMAND_FAILED',
    `Failed to copy App Group file from iOS device: ${copyError}`,
    execFailureDetails(copyResult, {
      cmd: 'xcrun',
      args,
      deviceId: device.id,
      appGroup,
      remotePath,
      hint:
        resolveIosDevicectlHint(copyResult.stdout, copyResult.stderr) ?? IOS_DEVICECTL_DEFAULT_HINT,
    }),
  );
}

export async function copyCoreDeviceRunnerFile(
  device: DeviceInfo,
  remotePath: string,
  outPath: string,
  env: Readonly<EnvMap>,
  timeoutMs = IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS,
): Promise<void> {
  const deadline = Deadline.fromTimeoutMs(timeoutMs);
  // Loaded on first use: the runner entry evaluates the whole runner client, which an Apple
  // physical-device import must not pay for.
  const { resolveRunnerContainerBundleIds } = await import('@agent-device/apple-runner');
  let copyResult = { exitCode: 1, stdout: '', stderr: '' };
  for (const bundleId of resolveRunnerContainerBundleIds(env)) {
    copyResult = await runXcrun(
      [
        'devicectl',
        'device',
        'copy',
        'from',
        '--device',
        device.id,
        '--source',
        remotePath,
        '--destination',
        outPath,
        '--domain-type',
        'appDataContainer',
        '--domain-identifier',
        bundleId,
      ],
      {
        allowFailure: true,
        timeoutMs: resolveCopyTimeoutMs(deadline, timeoutMs),
      },
    );
    if (copyResult.exitCode === 0) return;
  }

  const copyError =
    copyResult.stderr.trim() ||
    copyResult.stdout.trim() ||
    `devicectl exited with code ${copyResult.exitCode}`;
  throw new AppError('COMMAND_FAILED', `Failed to copy runner file from iOS device: ${copyError}`);
}

function resolveCopyTimeoutMs(
  deadline: Deadline,
  timeoutMs: number,
  step = 'runner file copy',
): number {
  const remainingMs = deadline.remainingMs();
  if (remainingMs > 0) return remainingMs;
  throw new AppError('COMMAND_FAILED', `iOS ${step} timed out after ${timeoutMs}ms`, {
    timeoutMs,
    step,
  });
}
