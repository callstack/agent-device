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
import { apksimControl, instanceRoot } from './control.ts';
import { readApksimState } from './views.ts';
import { apksimInteractor } from './interactions.ts';
import { type ApksimProcesses, launchOptions } from './lifecycle.ts';
import {
  installPackage,
  listPackages,
  prepareInstalledPackage,
  resolvePackage,
} from './packages.ts';

const owner = localRuntimeOwner('android');
const available = { available: true } as const;
const unsupported = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'This operation is unavailable on apksim.',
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
      performGesturePlan: available,
      performDirectionalFlingPlan: available,
      gestureViewport: available,
      readDisplayDensity: available,
      scrollDirection: available,
      ...settingsRuntimeOperationFacts({
        target: available,
        unsupported,
        write: { appearance: available, location: available },
      }),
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
  const control = apksimControl(root);
  const facts = apksimFacts(device);
  const resolver = {
    device,
    signal,
    resolveInteractor: async () => apksimInteractor(control, signal),
  };
  const ready = async () => {
    await listPackages(instance, signal);
    return { ...device, booted: true };
  };
  const stop = async () => {
    await processes.stop(instance);
    await processes.requireStopped(instance, control, signal);
  };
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
    listApps: async () => await listPackages(instance, signal),
    resolveOpenTarget: async ({ target, currentAppBundleId }) => ({
      appBundleId: target ? await resolvePackage(target, signal) : currentAppBundleId,
    }),
    prepareApplicationOpen: async () => {
      signal.throwIfAborted();
    },
    openApplication: async (input) => {
      const name = input.appBundleId;
      if (!input.target) return { timing: {} };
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
      await stop();
      if (input.target.toLowerCase().endsWith('.apk')) {
        await installPackage(instance, input.target, name, signal, fresh);
      } else {
        await prepareInstalledPackage(instance, name, signal, fresh);
      }
      await processes.launch(instance, name, args, control, signal);
      return { appBundleId: name, timing: {} };
    },
    deployApp: async (input) => {
      if (path.extname(input.appPath).toLowerCase() !== '.apk')
        throw new AppError('UNSUPPORTED_OPERATION', 'apksim installs APK files only.');
      const name = await resolvePackage(input.appPath, signal);
      if (input.replaceExisting && input.app !== name)
        throw new AppError('INVALID_ARGS', 'Reinstall requires the APK package name.');
      await stop();
      await installPackage(instance, input.appPath, name, signal, input.replaceExisting);
      return { packageName: name, launchTarget: name };
    },
    closeApplication: async (input) =>
      await processes.stop(instance, input.positionals[0] ?? input.appBundleId),
    finalizeApplicationClose: async () => await processes.stop(instance),
  };
  return {
    device,
    owner,
    facts,
    operations: Object.freeze(operations),
    [Symbol.asyncDispose]: async () => undefined,
  };
}
