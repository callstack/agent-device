import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { resolveAndroidAdbExecutor, runAdbShell, type AndroidAdbExecutor } from './adb-executor.ts';
import {
  parseAndroidDisplayRefreshRateHz,
  parseAndroidFramePerfSample,
  type AndroidFramePerfSample,
} from './perf-frame-parser.ts';

export type { AndroidFramePerfSample } from './perf-frame-parser.ts';

const ANDROID_FRAME_PERF_TIMEOUT_MS = 15_000;
const ANDROID_FRAME_RESET_TIMEOUT_MS = 3_000;
const ANDROID_DISPLAY_PROBE_TIMEOUT_MS = 3_000;

export type AndroidFramePerfOptions = {
  adb?: AndroidAdbExecutor;
};

export async function sampleAndroidFramePerf(
  device: DeviceInfo,
  packageName: string,
  options: AndroidFramePerfOptions = {},
): Promise<AndroidFramePerfSample> {
  const adb = resolveAndroidAdbExecutor(device, options.adb);
  try {
    const framestats = readAndroidFrameStats(adb, packageName);
    const displayRefreshRateHz = probeAndroidDisplayRefreshRateHz(adb);
    const result = await framestats;
    const measuredAt = new Date().toISOString();
    await resetAndroidFramePerfStats(device, packageName, options);
    return parseAndroidFramePerfSample(
      result.stdout,
      packageName,
      measuredAt,
      await displayRefreshRateHz,
    );
  } catch (error) {
    throw annotateAndroidFramePerfSamplingError(packageName, error);
  }
}

// The rate is optional evidence: a failed read leaves it unknown and never fails the sample.
async function probeAndroidDisplayRefreshRateHz(
  adb: AndroidAdbExecutor,
): Promise<number | undefined> {
  try {
    const display = await runAdbShell(adb, ['dumpsys', 'display'], {
      allowFailure: true,
      timeoutMs: ANDROID_DISPLAY_PROBE_TIMEOUT_MS,
    });
    return parseAndroidDisplayRefreshRateHz(display.stdout);
  } catch {
    return undefined;
  }
}

/** The read changes nothing on the device, so a stream the transport dropped runs once more. */
async function readAndroidFrameStats(adb: AndroidAdbExecutor, packageName: string) {
  const read = async () =>
    await runAdbShell(adb, ['dumpsys', 'gfxinfo', packageName, 'framestats'], {
      timeoutMs: ANDROID_FRAME_PERF_TIMEOUT_MS,
    });
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof AppError) || error.details?.adbFailure !== 'connection_dropped')
      throw error;
    return await read();
  }
}

export async function resetAndroidFramePerfStats(
  device: DeviceInfo,
  packageName: string,
  options: AndroidFramePerfOptions = {},
): Promise<void> {
  const adb = resolveAndroidAdbExecutor(device, options.adb);
  try {
    await runAdbShell(adb, ['dumpsys', 'gfxinfo', packageName, 'reset'], {
      allowFailure: true,
      timeoutMs: ANDROID_FRAME_RESET_TIMEOUT_MS,
    });
  } catch {
    // Reset is best-effort; sampling/open should still succeed if adb times out or disappears.
  }
}

function annotateAndroidFramePerfSamplingError(packageName: string, error: unknown): AppError {
  if (error instanceof AppError) {
    return new AppError(
      error.code,
      error.message,
      {
        ...(error.details ?? {}),
        metric: 'fps',
        package: packageName,
      },
      error,
    );
  }

  return new AppError(
    'COMMAND_FAILED',
    `Failed to sample Android fps for ${packageName}`,
    {
      metric: 'fps',
      package: packageName,
    },
    error,
  );
}
