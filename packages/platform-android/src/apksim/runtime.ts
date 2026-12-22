import path from 'node:path';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  localRuntimeOwner,
  PLATFORM_RUNTIME_REASONS,
  unavailableFact,
  type DeviceBinding,
  type DeviceBindingRequest,
  type RuntimeFacts,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import {
  createFullyUnavailablePlatformRuntimeFacts,
  createUnavailablePlatformRuntimeFacts,
} from '@agent-device/contracts/platform-runtime-unavailable';
import { bindLocalInteractorOperationSet } from '@agent-device/contracts/local-interactor-operation-set';
import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import type { AppLogRuntimeOperations } from '@agent-device/contracts/app-log-runtime';
import { defaultCaptureOnly } from '@agent-device/contracts/screenshot-runtime';
import { bindLocalSnapshotInteractor } from '@agent-device/contracts/snapshot-runtime';
import { keyboardRuntimeOperationFacts } from '@agent-device/contracts/keyboard-runtime';
import { settingsRuntimeOperationFacts } from '@agent-device/contracts/settings-runtime';
import { isDeepLinkTarget } from '@agent-device/contracts/command';
import { sleep } from '@agent-device/host-kit/retry';
import { resolveAndroidCli } from './android-cli.ts';
import { apksimControl, instanceRoot } from './control.ts';
import { ownedApksimControl } from './owner.ts';
import { readApksimState } from './views.ts';
import { apksimInteractor } from './interactions.ts';
import { type ApksimProcesses, launchOptions } from './lifecycle.ts';
import { refuseLink, requestedLink, startLink } from './links.ts';
import {
  installPackage,
  listPackages,
  prepareInstalledPackage,
  resolvePackage,
  stageApk,
} from './packages.ts';

const owner = localRuntimeOwner('android');
const available = { available: true } as const;
const unsupported = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'This operation is unavailable on apksim.',
);
const settingUnsupported = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'apksim supports only settings appearance light|dark|toggle.',
);

export function apksimFacts(device: DeviceInfo): RuntimeFacts<PlatformRuntimeOperations> {
  const base = createUnavailablePlatformRuntimeFacts(
    device,
    owner,
    createFullyUnavailablePlatformRuntimeFacts(unsupported),
  );
  return {
    ...base,
    operations: {
      ...base.operations,
      ensureReady: available,
      bootTarget: available,
      bootTargetHeadless: available,
      listApps: available,
      deployApp: available,
      appState: available,
      resolveOpenTarget: available,
      prepareApplicationOpen: available,
      openApplication: available,
      closeApplication: available,
      finalizeApplicationClose: available,
      captureSnapshot: available,
      captureScreenshot: available,
      focusPoint: available,
      tapPoint: available,
      longPressPoint: available,
      fillPoint: available,
      typeText: available,
      readTextAtPoint: available,
      back: available,
      setOrientation: available,
      ...keyboardRuntimeOperationFacts({
        unsupported,
        status: available,
        dismiss: available,
        enter: available,
      }),
      ...settingsRuntimeOperationFacts({
        target: available,
        unsupported: settingUnsupported,
        write: { appearance: available },
      }),
      readSetting: unsupported,
      performGesturePlan: available,
      performDirectionalFlingPlan: available,
      gestureViewport: available,
      readDisplayDensity: available,
      scrollDirection: available,
      appLogInspect: available,
      appLogDoctor: available,
      appLogStart: available,
      appLogReattach: available,
      appLogCleanup: available,
    },
  };
}

type StagedApk = Awaited<ReturnType<typeof stageApk>>;

/** The package an open names. A link alone names the app the session already runs. */
function openTarget({ target, appBundleId: name }: OpenApplicationInput) {
  if (!target)
    throw new AppError('INVALID_ARGS', 'Open a local APK or an installed package on APKSim.');
  const opensSessionApp = isDeepLinkTarget(target);
  if (!name && opensSessionApp)
    throw refuseLink('Open the app first, or use open <package> <url>.');
  if (!name) throw new AppError('INVALID_ARGS', 'Missing apksim package name.');
  return { target, name, opensSessionApp };
}

function stagedApkFor(target: string, name: string, staged: StagedApk | undefined) {
  const apk = staged?.target === target && staged.name === name ? staged.apk : undefined;
  if (!apk && !isDeepLinkTarget(target) && target.toLowerCase().endsWith('.apk'))
    throw new AppError('INVALID_ARGS', 'Open requires the inspected APK.');
  return apk;
}

/**
 * The package and optional link an open delivers. A plan without `launch` reaches the running app;
 * one with it restarts the app from the staged APK or the installed package.
 */
function openPlan(
  input: OpenApplicationInput,
  staged: StagedApk | undefined,
  running: (name: string) => boolean,
) {
  const { target, name, opensSessionApp } = openTarget(input);
  const link = requestedLink(input);
  const { args, fresh } = launchOptions(input, link);
  if (fresh && opensSessionApp)
    throw refuseLink('Clearing app state requires an app target, not a deep link.');
  const { relaunch, execution } = input;
  const changesLaunch = fresh || relaunch || execution.launchArgs?.length || execution.activity;
  if ((target === name || opensSessionApp) && !changesLaunch && running(name))
    return { name, link };
  return {
    name,
    link,
    // A link must not reach an app before an open of its package committed the attachment.
    attachable: target === name && link === undefined && !changesLaunch,
    launch: { apk: stagedApkFor(target, name, staged), args, fresh },
  };
}

export function bindApksim(
  request: DeviceBindingRequest,
  instance: string,
  processes: ApksimProcesses,
  appLogs: Partial<AppLogRuntimeOperations>,
): DeviceBinding<PlatformRuntimeOperations> {
  const {
    device,
    scope: { signal },
  } = request;
  const root = instanceRoot(instance);
  const control = processes.reportCrashes(
    instance,
    ownedApksimControl(root, () => processes.attachment(instance)),
  );
  const startup = apksimControl(root);
  const facts = apksimFacts(device);
  const resolver = {
    device,
    signal,
    resolveInteractor: async () => apksimInteractor(control, signal),
  };
  // Each operation resolves the CLI once, so every step of one open runs the same binary.
  // A canceled request reports its cancellation, not a missing CLI.
  const androidCli = async () => {
    signal.throwIfAborted();
    return await resolveAndroidCli();
  };
  const ready = async () => {
    await listPackages(await androidCli(), instance, signal);
    return { ...device, booted: true };
  };
  let staged: StagedApk | undefined;
  let pending: Awaited<ReturnType<ApksimProcesses['attach']>>;
  // The session outlives a refused close, so its finalization must keep the attachment too.
  let detachRefused = false;
  const operations: Partial<PlatformRuntimeOperations> = {
    ...appLogs,
    ...bindLocalInteractorOperationSet({
      ...resolver,
      facts: facts.operations,
      captureCapabilities: defaultCaptureOnly('apksim captures via control.sock'),
      pause: async (ms) => await sleep(ms, signal),
    }),
    appState: async () => await readApksimState(control, signal),
    captureSnapshot: bindLocalSnapshotInteractor(resolver).captureSnapshot,
    ensureReady: async () => ({ ...device, booted: true }),
    bootTarget: ready,
    bootTargetHeadless: ready,
    listApps: async () => await listPackages(await androidCli(), instance, signal),
    resolveOpenTarget: async ({ target, currentAppBundleId }) => {
      await staged?.dispose();
      staged = undefined;
      if (!target || isDeepLinkTarget(target)) return { appBundleId: currentAppBundleId };
      if (target.toLowerCase().endsWith('.apk')) {
        staged = await stageApk(target, signal);
        return { appBundleId: staged.name };
      }
      return { appBundleId: await resolvePackage(target, signal) };
    },
    prepareApplicationOpen: async () => {
      signal.throwIfAborted();
    },
    openApplication: async (input) => {
      await processes.requireAttachedAppRuns(instance, signal);
      const { name, link, attachable, launch } = openPlan(input, staged, (name) =>
        processes.owns(instance, name),
      );
      if (!launch) {
        if (link === undefined) {
          // The advice for an app that was already open is a relaunch, which a foreign app refuses.
          const alreadyForeground = !processes.isForeign(instance) || undefined;
          return { appBundleId: name, alreadyForeground, timing: {} };
        }
        await startLink(control, name, link, signal);
        return { appBundleId: name, timing: {} };
      }
      if (attachable) {
        pending = await processes.attach(instance, name, signal);
        const commit = () => {
          pending?.commit();
          pending = undefined;
        };
        if (pending) return { appBundleId: name, commit, timing: {} };
      }
      const cli = await androidCli();
      await processes.vacate(instance, startup, signal);
      if (launch.apk) await installPackage(cli, instance, launch.apk, name, signal, launch.fresh);
      else await prepareInstalledPackage(cli, instance, name, signal, launch.fresh);
      await processes.launch(cli, instance, name, launch.args, startup, signal, link);
      return { appBundleId: name, timing: {} };
    },
    deployApp: async (input) => {
      if (path.extname(input.appPath).toLowerCase() !== '.apk')
        throw new AppError('UNSUPPORTED_OPERATION', 'apksim installs APK files only.');
      await staged?.dispose();
      staged = await stageApk(input.appPath, signal);
      const { name, apk } = staged;
      if (input.replaceExisting && input.app !== name)
        throw new AppError('INVALID_ARGS', 'Reinstall requires the APK package name.');
      const cli = await androidCli();
      await processes.vacate(instance, startup, signal);
      await installPackage(cli, instance, apk, name, signal, input.replaceExisting);
      return { packageName: name, launchTarget: name };
    },
    closeApplication: async (input) => {
      const target = input.positionals[0] ?? input.appBundleId;
      const foreign = processes.isForeign(instance);
      // Only a close of a session names its app here. A selector alone cannot let go of the app.
      const detaches = foreign && input.appBundleId !== undefined;
      detachRefused = detaches;
      if (detaches || !foreign) await processes.stop(instance, target);
      detachRefused = false;
      if (!detaches) await processes.requireStopped(instance, startup, signal);
    },
    finalizeApplicationClose: async () => {
      if (!detachRefused) await processes.stop(instance);
    },
  };
  return {
    device,
    owner,
    facts,
    operations: Object.freeze(operations),
    [Symbol.asyncDispose]: async () => {
      await pending?.discard();
      await staged?.dispose();
    },
  };
}
