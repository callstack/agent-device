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
import { defaultCaptureOnly } from '@agent-device/contracts/screenshot-runtime';
import { bindLocalSnapshotInteractor } from '@agent-device/contracts/snapshot-runtime';
import { keyboardRuntimeOperationFacts } from '@agent-device/contracts/keyboard-runtime';
import { settingsRuntimeOperationFacts } from '@agent-device/contracts/settings-runtime';
import { sleep } from '@agent-device/host-kit/retry';
import { resolveAndroidCli } from './android-cli.ts';
import { apksimControl, instanceRoot } from './control.ts';
import { ownedApksimControl } from './owner.ts';
import { readApksimState } from './views.ts';
import { apksimInteractor } from './interactions.ts';
import { type ApksimProcesses, launchOptions } from './lifecycle.ts';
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
    },
  };
}

export function bindApksim(
  request: DeviceBindingRequest,
  instance: string,
  processes: ApksimProcesses,
): DeviceBinding<PlatformRuntimeOperations> {
  const {
    device,
    scope: { signal },
  } = request;
  const root = instanceRoot(instance);
  const control = ownedApksimControl(root);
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
  const stop = async (target?: string) => {
    await processes.stop(instance, target);
    await processes.requireStopped(instance, startup, signal);
  };
  let staged: Awaited<ReturnType<typeof stageApk>> | undefined;
  const operations: Partial<PlatformRuntimeOperations> = {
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
      if (target?.toLowerCase().endsWith('.apk')) {
        staged = await stageApk(target, signal);
        return { appBundleId: staged.name };
      }
      return { appBundleId: target ? await resolvePackage(target, signal) : currentAppBundleId };
    },
    prepareApplicationOpen: async () => {
      signal.throwIfAborted();
    },
    openApplication: async (input) => {
      const name = input.appBundleId;
      if (!input.target)
        throw new AppError('INVALID_ARGS', 'Open a local APK or an installed package on APKSim.');
      if (!name) throw new AppError('INVALID_ARGS', 'Missing apksim package name.');
      const { args, fresh } = launchOptions(input);
      if (
        !fresh &&
        !input.relaunch &&
        !input.execution.launchArgs?.length &&
        !input.execution.activity &&
        input.target === name &&
        processes.owns(instance, name)
      ) {
        return { appBundleId: name, alreadyForeground: true, timing: {} };
      }
      const apk = staged?.target === input.target && staged.name === name ? staged.apk : undefined;
      if (!apk && input.target.toLowerCase().endsWith('.apk'))
        throw new AppError('INVALID_ARGS', 'Open requires the inspected APK.');
      const cli = await androidCli();
      await stop();
      if (apk) await installPackage(cli, instance, apk, name, signal, fresh);
      else await prepareInstalledPackage(cli, instance, name, signal, fresh);
      await processes.launch(cli, instance, name, args, startup, signal);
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
      await stop();
      await installPackage(cli, instance, apk, name, signal, input.replaceExisting);
      return { packageName: name, launchTarget: name };
    },
    closeApplication: async (input) => await stop(input.positionals[0] ?? input.appBundleId),
    finalizeApplicationClose: async () => await processes.stop(instance),
  };
  return {
    device,
    owner,
    facts,
    operations: Object.freeze(operations),
    [Symbol.asyncDispose]: async () => await staged?.dispose(),
  };
}
