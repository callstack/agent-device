import type { DeviceInfo } from '@agent-device/kernel/device';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { withMethodScope } from '@agent-device/kernel/scoped-provider';
import { AppError } from '@agent-device/kernel/errors';
import { execFailureDetails, withCommandHost } from '@agent-device/host-kit/command';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import type {
  ProviderAndroidHost,
  ProviderAppleHost,
  ProviderHostCapabilities,
} from './sdk/plugin-device-host.ts';

type AndroidAdbProvider = import('@agent-device/platform-android/mechanics').AndroidAdbProvider;

type RunOnHost = <T>(task: () => Promise<T>) => Promise<T>;

function once<T>(load: () => Promise<T>): () => Promise<T> {
  let loading: Promise<T> | undefined;
  return () => (loading ??= load());
}

/**
 * The device capabilities every provider plugin `setup` host carries, built for `host`.
 */
export function createProviderHostCapabilities(host: HostEnvironment): ProviderHostCapabilities {
  const runOnHost: RunOnHost = (task) => withCommandHost({ host, requestEnv: undefined }, task);
  const stateDir = resolveDaemonPaths(host.env.AGENT_DEVICE_STATE_DIR, host).baseDir;
  return Object.freeze({
    stateDir,
    async loadHarmony(port, directory) {
      const { startInstalledPlatforms } = await import('./platform-runtime/installed-platforms.ts');
      const installed = await startInstalledPlatforms(host, stateDir, 'harmonyos');
      try {
        const { bindProvider } = installed.platforms.harmony.get();
        if (!bindProvider)
          throw new AppError(
            'COMMAND_FAILED',
            'Update the HarmonyOS platform plugin to attach a hosted phone.',
          );
        const binding = await bindProvider(port, directory);
        return { ...binding, close: installed.close };
      } catch (error) {
        await installed.close();
        throw error;
      }
    },
    loadAndroid: once(async () => await createProviderAndroidHost(runOnHost)),
    loadApple: once(async () => await createProviderAppleHost(host, runOnHost)),
    loadHostKit: once(async () => {
      const [{ retryWithPolicy, Deadline }, { extractArchiveSafely }] = await Promise.all([
        import('@agent-device/host-kit/retry'),
        import('@agent-device/host-kit/archive'),
      ]);
      return Object.freeze({ retryWithPolicy, Deadline, extractArchiveSafely, execFailureDetails });
    }),
  } satisfies ProviderHostCapabilities);
}

async function createProviderAndroidHost(runOnHost: RunOnHost): Promise<ProviderAndroidHost> {
  // The host adb port refuses an unbound host; this wiring binds it and loads no device state.
  await import('./platform-runtime-android-adb-host.ts');
  const [
    mechanics,
    { createAndroidInteractor },
    { getAndroidAppStateWithAdb },
    { createAndroidApplicationTools },
  ] = await Promise.all([
    import('@agent-device/platform-android/mechanics'),
    // `getInteractor` is synchronous, so the factory is loaded with the facet.
    import('./core/interactors/android.ts'),
    import('./platform-runtime.ts'),
    import('./platform-runtime-android-application-tools.ts'),
  ]);
  const applications = createAndroidApplicationTools();
  const scoped =
    (device: DeviceInfo, adb: AndroidAdbProvider): RunOnHost =>
    (task) =>
      runOnHost(() => mechanics.withAndroidAdbProvider(adb, { serial: device.id }, task));
  return Object.freeze({
    runAdb: async (invocation, options) =>
      await runOnHost(() => mechanics.runAndroidHostAdb(invocation, options)),
    deviceAdbInvocation: (serial, command) =>
      mechanics.androidAdbInvocation(mechanics.androidAdbSerialTarget(serial), command),
    hostAdbInvocation: (command) =>
      mechanics.androidAdbInvocation(mechanics.androidAdbHostTarget(), command),
    classifyAdbFailure: mechanics.classifyAdbFailure,
    adbError: (message, result, invocation) =>
      mechanics.androidAdbResultError(
        message,
        result,
        invocation
          ? { command: `adb ${mechanics.serializeAndroidAdbInvocation(invocation).join(' ')}` }
          : undefined,
      ),
    createAdbRoute: (options) => mechanics.createAndroidAdbRoute(options),
    closeAdbRoute: async (route) => await runOnHost(() => mechanics.closeAndroidAdbRoute(route)),
    excludeHostSerial: (serial) => mechanics.excludeAndroidHostSerial(serial),
    createLeaseInteractor: (device, adb, runner) =>
      withMethodScope(createAndroidInteractor(device, adb, runner), runOnHost),
    bindRuntimeHints: (device, adb) =>
      withMethodScope<ReturnType<ProviderAndroidHost['bindRuntimeHints']>>(
        {
          prepare: async (input) =>
            (await mechanics.loadAndroidMetro()).prepareAndroidMetro(device, input),
          forward: async (port) =>
            (await mechanics.loadAndroidMetro()).forwardAndroidMetro(device, port),
          applyRuntimeHints: (input) => applications.applyRuntimeHints(device, input),
          clearRuntimeHints: (input) => applications.clearRuntimeHints(device, input),
        },
        scoped(device, adb),
      ),
    bindPerformance: async (device, adb, runtimeHost, owner) => {
      const scopedHost = withMethodScope({ ...runtimeHost }, scoped(device, adb));
      return await mechanics.createAndroidPerfOperations({
        device,
        owner,
        resolveHost: () => scopedHost,
      });
    },
    bindAppLogs: async (adb, runtimeHost, owner, request) => {
      const run = scoped(request.device, adb) as RunOnHost;
      // Bound in the lease scope, so the logcat spawner and PID lookup it keeps answer through this
      // lease for every later step.
      const logs = await run(
        async () =>
          await (await mechanics.createLeaseAndroidAppLogRuntime(runtimeHost, owner)).bind(request),
      );
      const refuse = async (): Promise<never> => {
        throw new AppError('UNSUPPORTED_OPERATION', 'This Android lease cannot stream app logs.');
      };
      const log = logs.operations;
      return withMethodScope(
        {
          appLogInspect: log.appLogInspect ?? refuse,
          appLogDoctor: log.appLogDoctor ?? refuse,
          appLogStart: log.appLogStart ?? refuse,
          appLogReattach: log.appLogReattach ?? refuse,
          appLogCleanup: log.appLogCleanup ?? refuse,
        },
        run,
      );
    },
    bindDeployment: async (device, adb, request) => {
      const operations = await mechanics.createAndroidAppDeploymentOperations({
        ...request,
        device,
      });
      return withMethodScope({ ...operations }, scoped(device, adb));
    },
    createPortReverse: mechanics.createAndroidPortReverseManager,
    inferAppName: mechanics.inferAndroidAppName,
    listApps: async (adb, filter) =>
      (await mechanics.listAndroidAppsWithAdb(adb, { filter, target: 'mobile' })).map((app) => ({
        id: app.package,
        name: app.name,
      })),
    getForegroundApp: async (adb, signal) => {
      const app = await getAndroidAppStateWithAdb(
        async (args, options) => await adb(args, { ...options, signal }),
        signal,
      );
      return app.package ? { appId: app.package, activity: app.activity } : undefined;
    },
    getKeyboardState: mechanics.getAndroidKeyboardStatusWithAdb,
    dismissKeyboard: mechanics.dismissAndroidKeyboardWithAdb,
    readLogs: async (adb, lineLimit) =>
      await mechanics.captureAndroidLogcatWithAdb(adb, { lines: lineLimit, timeoutMs: 5_000 }),
    forceStopApp: async (adb, packageName, signal) => {
      await mechanics.runAdbShell(
        async (args, options) => await adb(args, { ...options, signal }),
        ['am', 'force-stop', packageName],
        { allowFailure: true },
      );
    },
  } satisfies ProviderAndroidHost);
}

async function createProviderAppleHost(
  host: HostEnvironment,
  runOnHost: RunOnHost,
): Promise<ProviderAppleHost> {
  const [
    runner,
    tools,
    { buildSimctlArgsForDevice },
    { createAppleApplicationTools },
    { parseApplePlist },
  ] = await Promise.all([
    import('@agent-device/platform-apple/runner/operations'),
    import('@agent-device/platform-apple/tool-provider'),
    import('@agent-device/platform-apple/simctl'),
    import('./platform-runtime-apple-application-tools.ts'),
    import('@agent-device/platform-apple/plist'),
  ]);
  const { resolveOpenTarget, applyRuntimeHints, clearRuntimeHints } = createAppleApplicationTools(
    host.env,
  );
  return Object.freeze({
    applicationTools: Object.freeze({ resolveOpenTarget, applyRuntimeHints, clearRuntimeHints }),
    runner: Object.freeze({
      // Both are built under this host, so no enclosing request's environment reaches the runner.
      createRuntime: async (options) =>
        await runOnHost(() => runner.createAppleRunnerRuntime({ ...options, host })),
      createLaunchedProvider: async (device, options) =>
        await runOnHost(() => runner.createLaunchedAppleRunnerProvider(device, options, host.env)),
      mintToken: runner.mintRunnerToken,
      listenerEnv: runner.runnerListenerEnv,
      startupTimeoutMs: runner.RUNNER_STARTUP_TIMEOUT_MS,
      xctestrunCaptureOptions: runner.RUNNER_XCTESTRUN_CAPTURE_OPTIONS,
    }),
    tools: Object.freeze({
      withProvider: tools.withAppleToolProvider,
      hasScopedProvider: tools.hasScopedAppleToolProvider,
      runXcrun: tools.runXcrun,
      simctlArgsForDevice: buildSimctlArgsForDevice,
      parsePlist: parseApplePlist,
    }),
    readBundleAppName: async (appPath) =>
      await runOnHost(async () => {
        const { readIosBundleInfo } = await import('@agent-device/platform-apple/install-artifact');
        return (await readIosBundleInfo(appPath)).appName;
      }),
  } satisfies ProviderAppleHost);
}
