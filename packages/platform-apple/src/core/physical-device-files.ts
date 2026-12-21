import path from 'node:path';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { AppError } from '@agent-device/kernel/errors';
import { ensureHostDirectory } from '@agent-device/host-kit/host-file';
import { Deadline } from '@agent-device/host-kit/retry';
import { IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS } from './config.ts';
import { IOS_DEVICECTL_DEFAULT_HINT, resolveIosDevicectlHint } from './devicectl.ts';
import { runXcrun } from './tool-provider.ts';

export async function copyCoreDeviceRunnerFile(
  device: DeviceInfo,
  remotePath: string,
  outPath: string,
  env: Readonly<EnvMap>,
  timeoutMs = IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS,
  options?: Readonly<{
    domain: 'appDataContainer' | 'appGroupDataContainer';
    domainIdentifier: string;
    signal?: AbortSignal;
  }>,
): Promise<void> {
  options?.signal?.throwIfAborted();
  const deadline = Deadline.fromTimeoutMs(timeoutMs);
  const domain = options?.domain ?? 'appDataContainer';
  const isAppGroup = domain === 'appGroupDataContainer';
  // Loaded on first use: the runner entry evaluates the whole runner client, which an Apple
  // physical-device import must not pay for.
  const identifiers = options
    ? [options.domainIdentifier]
    : (await import('@agent-device/apple-runner')).resolveRunnerContainerBundleIds(env);
  if (isAppGroup) {
    resolveCopyTimeoutMs(deadline, timeoutMs);
    await ensureHostDirectory(path.dirname(outPath));
    options?.signal?.throwIfAborted();
  }
  let copyResult = { exitCode: 1, stdout: '', stderr: '' };
  for (const domainIdentifier of identifiers) {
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
        domain,
        '--domain-identifier',
        domainIdentifier,
      ],
      {
        allowFailure: true,
        timeoutMs: resolveCopyTimeoutMs(deadline, timeoutMs),
        signal: options?.signal,
      },
    );
    if (copyResult.exitCode === 0) return;
  }

  const copyError =
    copyResult.stderr.trim() ||
    copyResult.stdout.trim() ||
    `devicectl exited with code ${copyResult.exitCode}`;
  throw new AppError(
    'COMMAND_FAILED',
    `Failed to copy ${isAppGroup ? 'App Group' : 'runner'} file from iOS device: ${copyError}`,
    isAppGroup
      ? {
          hint:
            resolveIosDevicectlHint(copyResult.stdout, copyResult.stderr) ??
            IOS_DEVICECTL_DEFAULT_HINT,
        }
      : undefined,
  );
}

function resolveCopyTimeoutMs(deadline: Deadline, timeoutMs: number): number {
  const remainingMs = deadline.remainingMs();
  if (remainingMs > 0) return remainingMs;
  throw new AppError('COMMAND_FAILED', `iOS runner file copy timed out after ${timeoutMs}ms`, {
    timeoutMs,
    step: 'runner file copy',
  });
}
