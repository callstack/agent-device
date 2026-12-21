import type { DeviceInfo } from '@agent-device/kernel/device';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { AppError } from '@agent-device/kernel/errors';
import { isCommandTimeoutError } from '@agent-device/host-kit/command';
import { Deadline } from '@agent-device/host-kit/retry';
import { IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS } from './config.ts';
import { resolveIosDevicectlHint } from './devicectl.ts';
import { runXcrun } from './tool-provider.ts';

const IOS_COPY_UNLOCK_HINT =
  'Unlock the device and retry; file copy can stall or fail while an iOS device is locked.';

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
    ).catch((error: unknown) => {
      if (isCommandTimeoutError(error) && error instanceof AppError) {
        throw new AppError(
          error.code,
          error.message,
          { ...(error.details ?? {}), hint: IOS_COPY_UNLOCK_HINT },
          error,
        );
      }
      throw error;
    });
    if (copyResult.exitCode === 0) return;
  }

  const copyError =
    copyResult.stderr.trim() ||
    copyResult.stdout.trim() ||
    `devicectl exited with code ${copyResult.exitCode}`;
  throw new AppError('COMMAND_FAILED', `Failed to copy runner file from iOS device: ${copyError}`, {
    hint: resolveIosDevicectlHint(copyResult.stdout, copyResult.stderr) ?? IOS_COPY_UNLOCK_HINT,
  });
}

function resolveCopyTimeoutMs(deadline: Deadline, timeoutMs: number): number {
  const remainingMs = deadline.remainingMs();
  if (remainingMs > 0) return remainingMs;
  throw new AppError('COMMAND_FAILED', `iOS runner file copy timed out after ${timeoutMs}ms`, {
    timeoutMs,
    step: 'runner file copy',
    hint: IOS_COPY_UNLOCK_HINT,
  });
}
