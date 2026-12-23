import path from 'node:path';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { AppError } from '@agent-device/kernel/errors';
import { type ExecResult, isCommandTimeoutError } from '@agent-device/host-kit/command';
import { ensureHostDirectory } from '@agent-device/host-kit/host-file';
import { Deadline } from '@agent-device/host-kit/retry';
import { IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS } from './config.ts';
import { resolveIosDevicectlHint } from './devicectl.ts';
import { runXcrun } from './tool-provider.ts';

const IOS_COPY_UNLOCK_HINT =
  'Unlock the device and retry; file copy can stall or fail while an iOS device is locked.';

const APP_GROUP_COPY_HINT =
  'Check that the remote path names an existing file in the App Group container and that the device is still connected, then retry.';

/** Only chooses which failure to report. Captured from devicectl 651.13.5 on an iPhone. */
const MISSING_CONTAINER_TEXT = 'ContainerLookupErrorDomain error -1';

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
  const failures: ExecResult[] = [];
  for (const domainIdentifier of identifiers) {
    const copyResult = await runXcrun(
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
    failures.push(copyResult);
  }

  const failure =
    failures.find(
      ({ stdout, stderr }) => !`${stderr}\n${stdout}`.includes(MISSING_CONTAINER_TEXT),
    ) ?? failures.at(-1);
  const { stdout = '', stderr = '', exitCode = 1 } = failure ?? {};
  const copyError = stderr.trim() || stdout.trim() || `devicectl exited with code ${exitCode}`;
  throw new AppError(
    'COMMAND_FAILED',
    `Failed to copy ${isAppGroup ? 'App Group' : 'runner'} file from iOS device: ${copyError}`,
    {
      hint:
        resolveIosDevicectlHint(stdout, stderr) ??
        (isAppGroup ? APP_GROUP_COPY_HINT : IOS_COPY_UNLOCK_HINT),
    },
  );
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
