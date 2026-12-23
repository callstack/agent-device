import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { shellFragment, shellQuote } from '@agent-device/kernel/device-shell';
import { sleep } from '@agent-device/host-kit/retry';
import { resolveAndroidAdbExecutor, runAdbShell, type AndroidAdbExecutor } from './adb-executor.ts';
import { annotateAndroidNativePerfError } from './perf-native-errors.ts';
import { buildAndroidNativePerfStopSummary } from './perf-native-summary.ts';
import {
  ANDROID_NATIVE_PROFILE_TIMEOUT_MS,
  ANDROID_NATIVE_REMOTE_DIR,
  ANDROID_PERF_TIMEOUT_MS,
  ANDROID_PERFETTO_METHOD,
  ANDROID_SIMPLEPERF_METHOD,
  type AndroidNativePerfOptions,
  type AndroidNativePerfSession,
  type AndroidNativePerfStopResult,
} from './perf-native-types.ts';
import { requireAndroidAdbHost, type AndroidAdbFileHost } from './adb-host.ts';

const ANDROID_NATIVE_ARTIFACT_POLL_INTERVAL_MS = 250;
const ANDROID_NATIVE_ARTIFACT_POLL_ATTEMPTS = 12;

export async function stopAndroidNativePerfSession(
  device: DeviceInfo,
  session: AndroidNativePerfSession,
  options: AndroidNativePerfOptions,
): Promise<AndroidNativePerfStopResult> {
  const adb = resolveAndroidAdbExecutor(device, options.adb);
  await stopAndroidBackgroundTool(adb, session);
  await waitForAndroidNativeArtifact(adb, session);
  await pullAndroidNativeArtifact(adb, session, options.files);
  const sizeBytes = await readFileSize(session.outPath, options.files);
  if (!options.leaveRemoteArtifact) await cleanupAndroidRemotePath(adb, session.remotePath);
  const stoppedAt = Date.now();
  const durationMs = Math.max(0, stoppedAt - session.startedAt);
  const summary = await buildAndroidNativePerfStopSummary(device, session, sizeBytes, durationMs, {
    adb,
  });
  return {
    ...session,
    action: 'stop',
    platform: 'android',
    state: 'stopped',
    stoppedAt,
    durationMs,
    sizeBytes,
    method: session.kind === 'simpleperf' ? ANDROID_SIMPLEPERF_METHOD : ANDROID_PERFETTO_METHOD,
    artifact: {
      path: session.outPath,
      sizeBytes,
    },
    summary,
    message: `Stopped Android ${session.kind} ${session.type} for ${session.packageName}`,
  };
}

export async function cleanupAndroidNativePerfSession(
  device: DeviceInfo,
  session: AndroidNativePerfSession,
  options: AndroidNativePerfOptions = {},
): Promise<void> {
  const adb = resolveAndroidAdbExecutor(device, options.adb);
  if (session.state === 'running') await stopAndroidBackgroundTool(adb, session);
  await removeAndroidPerfArtifact(adb, session.remotePath);
}

async function removeAndroidPerfArtifact(
  adb: AndroidAdbExecutor,
  remotePath: string,
): Promise<void> {
  const removed = await runAdbShell(adb, ['rm', '-f', remotePath], {
    timeoutMs: ANDROID_PERF_TIMEOUT_MS,
  });
  if (removed.exitCode !== 0 || removed.signal) {
    throw new AppError('COMMAND_FAILED', 'Android profiler artifact cleanup failed', {
      remotePath,
      exitCode: removed.exitCode,
    });
  }
}

export function buildAndroidNativeRemotePath(
  packageName: string,
  fileName: string,
  remoteDir = ANDROID_NATIVE_REMOTE_DIR,
): string {
  const safePackage = packageName.replaceAll(/[^A-Za-z0-9_.-]/g, '_');
  return `${remoteDir}/agent-device-${safePackage}-${randomUUID()}-${fileName}`;
}

export async function cleanupAndroidRemotePath(
  adb: AndroidAdbExecutor,
  remotePath: string,
): Promise<void> {
  try {
    await runAdbShell(adb, ['rm', '-f', remotePath], {
      allowFailure: true,
      timeoutMs: ANDROID_PERF_TIMEOUT_MS,
    });
  } catch {
    // Best-effort cleanup must not hide the primary profiling result.
  }
}

export async function writeJsonArtifact(
  outPath: string,
  value: unknown,
  files: Pick<AndroidAdbFileHost, 'ensureDirectory' | 'writeBytes'> = requireAndroidAdbHost().files,
): Promise<void> {
  await files.ensureDirectory(path.dirname(outPath));
  await files.writeBytes(outPath, Buffer.from(`${JSON.stringify(value, null, 2)}\n`));
}

export async function readFileSize(
  filePath: string,
  files: Pick<AndroidAdbFileHost, 'stat'> = requireAndroidAdbHost().files,
): Promise<number> {
  try {
    return (await files.stat(filePath)).size;
  } catch (error) {
    throw new AppError(
      'COMMAND_FAILED',
      `Profiler artifact was not written: ${filePath}`,
      {
        outPath: filePath,
        hint: 'Retry the profiling command and check daemon logs if the artifact path is still missing.',
      },
      error,
    );
  }
}

async function stopAndroidBackgroundTool(
  adb: AndroidAdbExecutor,
  session: AndroidNativePerfSession,
): Promise<void> {
  try {
    if (!/^[1-9]\d*$/.test(session.profilerPid)) {
      throw new AppError('COMMAND_FAILED', 'Invalid Android profiler PID');
    }
    const result = await runAdbShell(adb, [shellFragment(buildStopProfilerCommand(session))], {
      timeoutMs: ANDROID_NATIVE_PROFILE_TIMEOUT_MS,
    });
    if (result.exitCode !== 0 || result.signal) {
      throw new AppError('COMMAND_FAILED', 'Could not verify or stop Android profiler', {
        exitCode: result.exitCode,
      });
    }
  } catch (error) {
    throw annotateAndroidNativePerfError('stop', session.kind, session.packageName, error);
  }
}

function buildStopProfilerCommand(session: AndroidNativePerfSession): string {
  // Android mksh reads NUL-delimited argv, preserving the exact capture path.
  return `pid=${shellQuote(session.profilerPid)}
tool=${shellQuote(session.kind)}
out=${shellQuote(session.remotePath)}
owns_output() {
  IFS= read -r exe || return 1
  [ "\${exe##*/}" = "$tool" ] || return 1
  prev=''
  while IFS= read -r arg; do
    if [ "$prev" = '-o' ] && [ "$arg" = "$out" ]; then return 0; fi
    prev=$arg
  done
  return 1
}
exited() {
  [ -d "/proc/$pid" ] || return 0
  stat=$(cat "/proc/$pid/stat" 2>/dev/null) || { [ ! -d "/proc/$pid" ]; return; }
  case "\${stat##*) }" in "Z "*) return 0 ;; *) return 1 ;; esac
}
require_owner() {
  exited && exit 0
  tr '\\n\\000' '\\001\\n' < "/proc/$pid/cmdline" | owns_output || { exited && exit 0; exit 1; }
}
wait_for_exit() {
  for i in 1 2 3 4 5 6 7 8 9 10; do
    exited && exit 0
    sleep 0.2
  done
}
require_owner
kill -INT "$pid" 2>/dev/null || { exited && exit 0; exit 1; }
wait_for_exit
require_owner
kill -TERM "$pid" 2>/dev/null || { exited && exit 0; exit 1; }
wait_for_exit
exited`;
}

async function pullAndroidNativeArtifact(
  adb: AndroidAdbExecutor,
  session: AndroidNativePerfSession,
  files: Pick<AndroidAdbFileHost, 'ensureDirectory'> | undefined,
): Promise<void> {
  await (files ?? requireAndroidAdbHost().files).ensureDirectory(path.dirname(session.outPath));
  try {
    await adb(['pull', session.remotePath, session.outPath], {
      timeoutMs: ANDROID_NATIVE_PROFILE_TIMEOUT_MS,
    });
  } catch (error) {
    throw new AppError(
      'COMMAND_FAILED',
      `Failed to pull Android ${session.kind} artifact for ${session.packageName}`,
      {
        package: session.packageName,
        tool: session.kind,
        remotePath: session.remotePath,
        outPath: session.outPath,
        hint: 'Check that the profiling command ran long enough to create an artifact, then retry stop with the same session.',
      },
      error,
    );
  }
}

async function waitForAndroidNativeArtifact(
  adb: AndroidAdbExecutor,
  session: AndroidNativePerfSession,
): Promise<void> {
  let previousSize: number | undefined;
  for (let attempt = 0; attempt < ANDROID_NATIVE_ARTIFACT_POLL_ATTEMPTS; attempt += 1) {
    const size = await readAndroidRemoteFileSize(adb, session.remotePath);
    if (size !== undefined && size > 0 && size === previousSize) {
      return;
    }
    previousSize = size;
    await sleep(ANDROID_NATIVE_ARTIFACT_POLL_INTERVAL_MS);
  }
  throw new AppError('COMMAND_FAILED', `Android ${session.kind} artifact is not ready to pull`, {
    package: session.packageName,
    tool: session.kind,
    remotePath: session.remotePath,
    hint: 'The profiler stopped, but the remote artifact was missing, empty, or still changing. Retry stop with the same session or inspect the device-side artifact.',
  });
}

async function readAndroidRemoteFileSize(
  adb: AndroidAdbExecutor,
  remotePath: string,
): Promise<number | undefined> {
  const quotedPath = shellQuote(remotePath);
  const result = await runAdbShell(
    adb,
    [
      shellFragment(
        `if [ -f ${quotedPath} ]; then stat -c %s ${quotedPath} 2>/dev/null || wc -c < ${quotedPath}; fi`,
      ),
    ],
    {
      allowFailure: true,
      timeoutMs: ANDROID_PERF_TIMEOUT_MS,
    },
  );
  if (result.exitCode !== 0) return undefined;
  const value = Number(result.stdout.trim().split(/\s+/)[0]);
  return Number.isFinite(value) ? value : undefined;
}
