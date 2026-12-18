import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { shellFragment, shellQuote } from '@agent-device/kernel/device-shell';
import { resolveAndroidAdbExecutor, runAdbShell, type AndroidAdbExecutor } from './adb-executor.ts';
import { requireAndroidAdbHost, type AndroidAdbFileHost } from './adb-host.ts';
import {
  buildAndroidNativeRemotePath,
  cleanupAndroidRemotePath,
  readFileSize,
  stopAndroidNativePerfSession,
  writeJsonArtifact,
} from './perf-native-artifacts.ts';
import {
  ANDROID_SIMPLEPERF_REASONS,
  annotateAndroidNativePerfError,
} from './perf-native-errors.ts';
import { parseSimpleperfReportEntries } from './perf-native-report.ts';
import {
  assertAndroidNativeToolAvailable,
  findPidToken,
  resolveAndroidAppPid,
} from './perf-native-process.ts';
import {
  ANDROID_NATIVE_MAX_SECONDS,
  ANDROID_NATIVE_PROFILE_TIMEOUT_MS,
  ANDROID_NATIVE_REMOTE_DIR,
  ANDROID_PERF_TIMEOUT_MS,
  ANDROID_SIMPLEPERF_METHOD,
  type AndroidNativePerfOptions,
  type AndroidNativePerfSession,
  type AndroidNativePerfStartResult,
  type AndroidNativePerfStopResult,
  type AndroidSimpleperfReportResult,
} from './perf-native-types.ts';

const SIMPLEPERF_AGENT_TOP_FUNCTION_LIMIT = 10;

export async function startAndroidSimpleperfProfile(
  device: DeviceInfo,
  packageName: string,
  outPath: string,
  options: AndroidNativePerfOptions = {},
): Promise<AndroidNativePerfStartResult> {
  const adb = resolveAndroidAdbExecutor(device, options.adb);
  const appPid = await resolveAndroidAppPid(adb, packageName);
  await assertAndroidNativeToolAvailable(adb, 'simpleperf', packageName);
  const remotePath = buildAndroidNativeRemotePath(packageName, 'cpu.perf.data');
  let profilerPid: string;
  try {
    profilerPid = await startAndroidSimpleperfBackgroundTool(adb, appPid, remotePath, packageName);
  } catch (error) {
    await cleanupAndroidRemotePath(adb, remotePath);
    throw error;
  }
  const session = {
    type: 'cpu-profile',
    kind: 'simpleperf',
    packageName,
    appPid,
    profilerPid,
    remotePath,
    outPath,
    startedAt: Date.now(),
    state: 'running',
  } satisfies AndroidNativePerfSession;
  return {
    ...session,
    action: 'start',
    platform: 'android',
    method: ANDROID_SIMPLEPERF_METHOD,
    message: `Started Android Simpleperf CPU profile for ${packageName}`,
  };
}

export async function stopAndroidSimpleperfProfile(
  device: DeviceInfo,
  session: AndroidNativePerfSession,
  outPath: string,
  options: AndroidNativePerfOptions = {},
): Promise<AndroidNativePerfStopResult> {
  return await stopAndroidNativePerfSession(device, { ...session, outPath }, options);
}

export async function writeAndroidSimpleperfReport(
  device: DeviceInfo,
  session: AndroidNativePerfSession,
  outPath: string,
  options: AndroidNativePerfOptions = {},
): Promise<AndroidSimpleperfReportResult> {
  const adb = resolveAndroidAdbExecutor(device, options.adb);
  await assertAndroidNativeToolAvailable(adb, 'simpleperf', session.packageName);
  const report = await runAndroidSimpleperfReport(adb, session, options.files);
  const generatedAt = new Date().toISOString();
  const entries = parseSimpleperfReportEntries(report.stdout);
  const topFunctions = entries.slice(0, SIMPLEPERF_AGENT_TOP_FUNCTION_LIMIT).map((entry) => ({
    symbol: entry.symbol ?? '<unknown>',
    binary: entry.dso,
    selfSamplePercent: entry.percentage,
  }));
  const payload = {
    kind: 'simpleperf-report',
    generatedAt,
    packageName: session.packageName,
    appPid: session.appPid,
    sourceProfilePath: session.outPath,
    sourceRemotePath: session.remotePath,
    entryCount: entries.length,
    summary: { topFunctions },
    entries,
  };
  await writeJsonArtifact(outPath, payload, options.files);
  const sizeBytes = await readFileSize(outPath, options.files);
  return {
    action: 'report',
    platform: 'android',
    type: 'cpu-profile-report',
    kind: 'simpleperf',
    packageName: session.packageName,
    appPid: session.appPid,
    sourceProfilePath: session.outPath,
    outPath,
    sizeBytes,
    generatedAt,
    entryCount: entries.length,
    summary: { topFunctions },
    method: ANDROID_SIMPLEPERF_METHOD,
    message: `Wrote Android Simpleperf report for ${session.packageName}`,
  };
}

async function startAndroidSimpleperfBackgroundTool(
  adb: AndroidAdbExecutor,
  appPid: string,
  remotePath: string,
  packageName: string,
): Promise<string> {
  let target: string[] | undefined;
  try {
    target = await resolveSimpleperfRecordTarget(adb, appPid, packageName);
    const result = await runAdbShell(
      adb,
      [shellFragment(buildSimpleperfStartCommand(target, remotePath))],
      {
        timeoutMs: ANDROID_NATIVE_PROFILE_TIMEOUT_MS,
      },
    );
    const pid = findPidToken(result.stdout);
    if (pid) return pid;
    throw new AppError('COMMAND_FAILED', 'Android simpleperf did not return a profiler pid', {
      package: packageName,
      tool: 'simpleperf',
      hint: 'Retry perf. If simpleperf exits immediately, verify the app is profileable and the device permits native profiling.',
    });
  } catch (error) {
    const annotated = annotateAndroidNativePerfError('start', 'simpleperf', packageName, error);
    if (target?.[0] !== '-p' || !isRefusedSimpleperfPidAttach(error)) throw annotated;
    throw new AppError(
      annotated.code,
      annotated.message,
      {
        ...annotated.details,
        reason: ANDROID_SIMPLEPERF_REASONS.appNotProfileable.reason,
        hint: `${packageName} is neither debuggable nor profileable, so Simpleperf attached to its process, which this device refused. Install a debuggable or profileable build, then retry perf cpu profile start.`,
      },
      annotated,
    );
  }
}

// Simpleperf's event_selection_set.cpp prints "failed to open perf event file for event_type
// <event>: Permission denied" when the kernel refuses perf_event_open for the target. The start
// command forwards that stderr with a non-zero exit, which the ADB executor raises in its details.
const SIMPLEPERF_PERF_EVENT_REFUSED =
  /failed to open perf event file for event_type \S+: Permission denied/;

function isRefusedSimpleperfPidAttach(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  const { exitCode, stderr } = error.details ?? {};
  return (
    typeof exitCode === 'number' &&
    exitCode !== 0 &&
    typeof stderr === 'string' &&
    SIMPLEPERF_PERF_EVENT_REFUSED.test(stderr)
  );
}

// A debuggable app, or one profileable from shell, records from its own context with `--app` on
// every build, whatever the device's perf hardening. Only an app with neither flag is attached by
// pid, which a hardened device refuses. Flags that cannot be read are treated as profileable.
async function resolveSimpleperfRecordTarget(
  adb: AndroidAdbExecutor,
  appPid: string,
  packageName: string,
): Promise<string[]> {
  const result = await runAdbShell(adb, ['dumpsys', 'package', packageName], {
    allowFailure: true,
    timeoutMs: ANDROID_PERF_TIMEOUT_MS,
  });
  const appContext = result.exitCode !== 0 || isDebuggableOrShellProfileable(result.stdout);
  return appContext ? ['--app', packageName] : ['-p', appPid];
}

function isDebuggableOrShellProfileable(packageDump: string): boolean {
  return (
    /^\s*pkgFlags=\[[^\]]*\bDEBUGGABLE\b/m.test(packageDump) ||
    /^\s*privatePkgFlags=\[[^\]]*\bPROFILEABLE_BY_SHELL\b/m.test(packageDump)
  );
}

function buildSimpleperfStartCommand(target: string[], remotePath: string): string {
  return buildBackgroundShellCommand(
    [
      'simpleperf',
      'record',
      '-e',
      'cpu-clock:u',
      ...target,
      '-o',
      remotePath,
      '--duration',
      String(ANDROID_NATIVE_MAX_SECONDS),
    ],
    'simpleperf',
  );
}

function buildBackgroundShellCommand(argv: string[], label: string): string {
  const command = argv.map(shellQuote).join(' ');
  const stderrPath = `${ANDROID_NATIVE_REMOTE_DIR}/agent-device-${label}-${Date.now()}.err`;
  return [
    `err=${shellQuote(stderrPath)}`,
    `(${command}) >/dev/null 2>"$err" & pid=$!`,
    'sleep 1',
    'if kill -0 "$pid" 2>/dev/null; then rm -f "$err"; echo "$pid"; exit 0; fi',
    'cat "$err" >&2',
    'rm -f "$err"',
    'exit 1',
  ].join('; ');
}

async function runAndroidSimpleperfReport(
  adb: AndroidAdbExecutor,
  session: AndroidNativePerfSession,
  files: Pick<AndroidAdbFileHost, 'stat'> = requireAndroidAdbHost().files,
): Promise<{ stdout: string }> {
  const artifact = await files.stat(session.outPath).catch(() => undefined);
  if (
    !artifact?.isFile ||
    artifact.size === 0 ||
    (session.sizeBytes !== undefined && artifact.size !== session.sizeBytes)
  ) {
    throw new AppError('COMMAND_FAILED', 'Stopped Simpleperf artifact is missing or changed');
  }
  const remotePath = buildAndroidNativeRemotePath(session.packageName, 'report.perf.data');
  try {
    const staged = await adb(['push', session.outPath, remotePath], {
      timeoutMs: ANDROID_NATIVE_PROFILE_TIMEOUT_MS,
    });
    if (staged.exitCode !== 0 || staged.signal) {
      throw new AppError('COMMAND_FAILED', 'Failed to stage the stopped Simpleperf artifact', {
        exitCode: staged.exitCode,
      });
    }
    return await runAdbShell(
      adb,
      ['simpleperf', 'report', '-i', remotePath, '--sort', 'comm,dso,symbol'],
      {
        timeoutMs: ANDROID_NATIVE_PROFILE_TIMEOUT_MS,
      },
    );
  } catch (error) {
    throw annotateAndroidNativePerfError('report', 'simpleperf', session.packageName, error);
  } finally {
    await cleanupAndroidRemotePath(adb, remotePath);
  }
}
