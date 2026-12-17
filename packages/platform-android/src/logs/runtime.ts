import type { AppLogRuntimeHost } from '@agent-device/contracts/app-log-runtime';
import type { RuntimeOwnerRef } from '@agent-device/contracts/platform-runtime';
import {
  appLogCommandSucceeded,
  bestEffortAppLogCheck,
  createPidScopedAppLogRuntimeOwner,
  firstNumericAppLogPid,
  resolveFirstNumericAppLogPid,
} from '@agent-device/capture-kit';
import { AppError } from '@agent-device/kernel/errors';
import { isApksimSerial, type DeviceInfo } from '@agent-device/kernel/device';
import type { AndroidAdbExecutor } from '../adb-transport.ts';
import { deviceShellArgv } from '@agent-device/kernel/device-shell';
import { apksimAppLogPlan, doctorApksimAppLogs, type ApksimLogProcesses } from '../apksim/logs.ts';
import { assertAndroidLogPackageSafe } from './package-name.ts';
import { androidAppLogDescriptorCodec, createAndroidAppLogEnvelope } from './descriptor.ts';

const START_UNAVAILABLE_HINT =
  'The selected Android transport cannot start a background adb logcat stream.';

export function createAndroidAppLogRuntime(host: AppLogRuntimeHost, apksim: ApksimLogProcesses) {
  return createAppLogRuntime(host, { apksim });
}

/**
 * App logs for a device a provider lease reaches through its own ADB connection. Bind and start it
 * inside that lease's ADB scope: the stream, its later PID lookups and the doctor checks keep the
 * connection of the request that started them, and never reach host adb.
 */
export function createLeaseAndroidAppLogRuntime(host: AppLogRuntimeHost, owner: RuntimeOwnerRef) {
  return createAppLogRuntime(host, { owner });
}

function createAppLogRuntime(
  host: AppLogRuntimeHost,
  route: Readonly<{ apksim?: ApksimLogProcesses; owner?: RuntimeOwnerRef }>,
) {
  const { apksim, owner } = route;
  return createPidScopedAppLogRuntimeOwner(host, {
    family: 'android',
    ...(owner ? { owner } : {}),
    backend: 'android',
    label: 'Android',
    codec: androidAppLogDescriptorCodec,
    startUnavailableHint: START_UNAVAILABLE_HINT,
    cleanupFailureMessage: 'Android app-log cleanup did not settle every owned resource',
    doctor: async ({ host: runtimeHost, device, signal }, appBundleId) =>
      apksim && isApksimSerial(device.id)
        ? await doctorApksimAppLogs(device, appBundleId, signal, apksim)
        : await doctorAndroidAppLogs(
            owner ? await requireLeaseAdb(device) : runtimeHost,
            device.id,
            appBundleId,
            signal,
          ),
    validateStart: ({ input }) => assertAndroidLogPackageSafe(input.appBundleId),
    process: async ({ host: runtimeHost, device, input }) =>
      apksim && isApksimSerial(device.id)
        ? apksimAppLogPlan(device, input.appBundleId, apksim)
        : {
            resolvePid: androidPidResolver(
              owner ? await requireLeaseAdb(device) : runtimeHost,
              device.id,
              input.appBundleId,
            ),
            command: (pid) => ({
              kind: 'android-adb',
              serial: device.id,
              args: ['logcat', '-v', 'time', '--pid', pid],
              options: { allowFailure: true },
            }),
          },
    descriptor: ({ artifacts, lifetimeId, transport, device }) =>
      ({
        transport: isApksimSerial(device.id)
          ? 'android-apksim-control'
          : transport.mode === 'transport-composed'
            ? 'android-logcat-transport-composed'
            : 'android-logcat-local',
        ...artifacts,
        lifetimeId,
      }) as const,
    envelope: ({ input, device, owner, descriptor }) =>
      createAndroidAppLogEnvelope({
        sessionId: input.sessionId,
        device,
        owner,
        fence: input.fence,
        descriptor,
      }),
  });
}

/** The lease's ADB executor from the active scope, kept for steps that run after this request. */
async function requireLeaseAdb(device: DeviceInfo): Promise<AndroidAdbExecutor> {
  const { resolveScopedAndroidAdbExecutor } = await import('../adb-executor.ts');
  const adb = resolveScopedAndroidAdbExecutor(device);
  if (!adb) throw new AppError('DEVICE_NOT_FOUND', 'The Android lease has no ADB connection.');
  return adb;
}

/** Host commands for a local device, or the lease's own executor for a leased one. */
type AndroidLogRoute = AppLogRuntimeHost | AndroidAdbExecutor;

function androidPidResolver(route: AndroidLogRoute, deviceId: string, appBundleId: string) {
  if (typeof route !== 'function') {
    return async (signal?: AbortSignal) =>
      await resolveFirstNumericAppLogPid(route, androidPidRequest(deviceId, appBundleId), signal);
  }
  return async (signal?: AbortSignal) => {
    const { runAdbShell } = await import('../adb-executor.ts');
    const result = await runAdbShell(route, ['pidof', appBundleId], {
      allowFailure: true,
      timeoutMs: 5_000,
      signal,
    });
    return firstNumericAppLogPid(result.stdout);
  };
}

async function androidAdbAnswers(route: AndroidLogRoute, deviceId: string, signal: AbortSignal) {
  if (typeof route !== 'function') {
    return appLogCommandSucceeded(
      await route.commands.run(
        {
          executable: 'adb',
          args: deviceShellArgv('adb', 'shell', ['echo', 'ok'], ['-s', deviceId]),
          allowFailure: true,
          timeoutMs: 1_000,
        },
        signal,
      ),
    );
  }
  const { runAdbShell } = await import('../adb-executor.ts');
  const result = await runAdbShell(route, ['echo', 'ok'], {
    allowFailure: true,
    timeoutMs: 1_000,
    signal,
  });
  return result.exitCode === 0;
}

async function doctorAndroidAppLogs(
  route: AndroidLogRoute,
  deviceId: string,
  appBundleId: string | undefined,
  signal: AbortSignal,
) {
  const checks: Record<string, boolean> = {};
  checks.adbAvailable = await bestEffortAppLogCheck(
    async () => await androidAdbAnswers(route, deviceId, signal),
    signal,
  );
  if (appBundleId) {
    const resolvePid = androidPidResolver(route, deviceId, appBundleId);
    checks.androidPidVisible = await bestEffortAppLogCheck(
      async () => Boolean(await resolvePid(signal)),
      signal,
    );
  }
  return {
    backend: 'android' as const,
    checks,
    notes: appBundleId
      ? []
      : ['No app bundle is tracked in this session. Run open <app> first for app-scoped logs.'],
  };
}

function androidPidRequest(deviceId: string, appBundleId: string) {
  return {
    executable: 'adb',
    args: deviceShellArgv('adb', 'shell', ['pidof', appBundleId], ['-s', deviceId]),
    allowFailure: true,
    timeoutMs: 5_000,
  } as const;
}
