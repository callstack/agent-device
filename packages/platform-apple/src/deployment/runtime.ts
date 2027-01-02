import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { resolveAppleToolProvider } from '../core/tool-provider.ts';
import type {
  AddMediaInput,
  AddMediaResult,
  AppDeploymentInput,
  AppDeploymentInstaller,
  AppDeploymentResult,
  AppDeploymentRuntimeOperations,
  AppUninstallInput,
  AppUninstallResult,
  DeployMaterializedAppInput,
  MaterializeAppSourceInput,
  PullAppGroupFileInput,
  PushNotificationInput,
} from '@agent-device/contracts/app-deployment-runtime';
import type {
  AppleToolRequest,
  HostCommandResult,
} from '@agent-device/contracts/platform-runtime-host';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import {
  type RuntimeOperationFact,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import { isHandheldAppleDevice, isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError, discloseDispatchAfterSteps } from '@agent-device/kernel/errors';
import { requireExecSuccess } from '@agent-device/host-kit/command';
import {
  copyHostFile,
  makeHostTemporaryDirectory,
  removeHostDirectory,
} from '@agent-device/host-kit/host-file';
import { Deadline } from '@agent-device/host-kit/retry';
import { isMissingAppErrorOutput } from '../core/physical-device-apps.ts';
import {
  IOS_APP_UNINSTALL_TIMEOUT_MS,
  IOS_DEVICE_INSTALL_TIMEOUT_MS,
  IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS,
} from '../core/config.ts';
import { IOS_DEVICECTL_DEFAULT_HINT, resolveIosDevicectlHint } from '../core/devicectl.ts';
import { ensureAppleReady } from '../readiness/runtime.ts';
import { scopeSimctlArgsForDevice } from '../core/simctl.ts';

const IOS_SIMULATOR_ADD_MEDIA_TIMEOUT_MS = 60_000;
/** A file name has at most 255 bytes, and the extension needs four of them. */
const MAX_MEDIA_NAME_BYTES = 251;

const available = Object.freeze({ available: true } as const);
const coreDeviceRequired = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceBackend.reason,
  hint: 'This command requires a CoreDevice-backed physical iOS device. The selected XCTest backend supports open, close, interactions, snapshots, and screenshots.',
} as const);
const simulatorOnly = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  hint: 'Push notifications are supported on Apple simulators only.',
} as const);
const mediaSimulatorOnly = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  hint: 'media add supports iPhone and iPad simulators, not physical devices.',
} as const);
const unsupportedLeaf = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
} as const);
const unsupportedKind = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
} as const);

export function appleAppDeploymentFacts(device: DeviceInfo): Readonly<{
  deployApp: RuntimeOperationFact;
  materializeAppSource: RuntimeOperationFact;
  deployMaterializedApp: RuntimeOperationFact;
  sendPushNotification: RuntimeOperationFact;
  pullAppGroupFile: RuntimeOperationFact;
  addMedia: RuntimeOperationFact;
  uninstallApp: RuntimeOperationFact;
}> {
  const deploy = appleDeployFact(device);
  return Object.freeze({
    deployApp: deploy,
    materializeAppSource: deploy,
    deployMaterializedApp: deploy,
    sendPushNotification: applePushFact(device),
    pullAppGroupFile: deploy,
    addMedia: appleMediaFact(device),
    uninstallApp: deploy,
  });
}

export function createAppleAppDeploymentOperations(params: {
  host: PlatformRuntimeHost;
  device: DeviceInfo;
  signal: AbortSignal;
  install?: AppDeploymentInstaller;
}): Partial<AppDeploymentRuntimeOperations> {
  const { host, device, signal } = params;
  const install = params.install;
  const facts = appleAppDeploymentFacts(device);
  return Object.freeze({
    ...(facts.deployApp.available
      ? {
          deployApp: async (input: AppDeploymentInput) =>
            await deployAppleApp(host, device, input, signal, install),
          materializeAppSource: async (input: MaterializeAppSourceInput) =>
            await host.appleDeployment.prepareArtifact(input, { signal }),
          deployMaterializedApp: async (input: DeployMaterializedAppInput) =>
            await deployPreparedAppleApp(host, device, input, signal, install),
          pullAppGroupFile: async (input: PullAppGroupFileInput) =>
            await pullAppleAppGroupFile(host, device, input, signal),
          uninstallApp: async (input: AppUninstallInput) =>
            await uninstallResolvedAppleApp(host, device, input, signal),
        }
      : {}),
    ...(facts.sendPushNotification.available
      ? {
          sendPushNotification: async (input: PushNotificationInput) => {
            await pushAppleNotification(host, device, input, signal);
            return {};
          },
        }
      : {}),
    ...(facts.addMedia.available
      ? {
          addMedia: async (input: AddMediaInput) =>
            await addSimulatorMedia(host, device, input, signal),
        }
      : {}),
  });
}

async function deployAppleApp(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: AppDeploymentInput,
  signal: AbortSignal,
  install?: AppDeploymentInstaller,
): Promise<AppDeploymentResult> {
  if (input.replaceExisting) {
    return await host.appleDeployment.withInvalidatedAppResolutionCache(device, async () => {
      const bundleId = await host.appleDeployment.resolveAppBundleId(device, input.app);
      const artifact = await host.appleDeployment.prepareArtifact(
        { source: { kind: 'path', path: input.appPath } },
        { appIdentifierHint: input.app, signal },
      );
      try {
        await uninstallAppleApp(host, device, bundleId, signal);
        try {
          if (install) await install(artifact, signal);
          else await installAppleApp(host, device, artifact.installablePath, signal);
        } catch (error) {
          throw discloseDispatchAfterSteps(error, 1);
        }
        return { bundleId, launchTarget: bundleId };
      } finally {
        await artifact.cleanup();
      }
    });
  }

  const artifact = await host.appleDeployment.prepareArtifact(
    { source: { kind: 'path', path: input.appPath } },
    { appIdentifierHint: input.app, signal },
  );
  try {
    return await deployPreparedAppleApp(host, device, { artifact }, signal, install);
  } finally {
    await artifact.cleanup();
  }
}

async function uninstallResolvedAppleApp(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: AppUninstallInput,
  signal: AbortSignal,
): Promise<AppUninstallResult> {
  return await host.appleDeployment.withInvalidatedAppResolutionCache(device, async () => {
    await ensureAppleReady(host, device, signal);
    let bundleId: string;
    try {
      bundleId = await host.appleDeployment.resolveAppBundleId(device, input.app, {
        installedOnly: true,
      });
    } catch (error) {
      const notInstalled = error instanceof AppError && error.code === 'APP_NOT_INSTALLED';
      if (notInstalled && input.app.trim().includes('.')) return { wasInstalled: false };
      throw error;
    }
    await uninstallAppleApp(host, device, bundleId, signal);
    return { wasInstalled: true, bundleId };
  });
}

async function deployPreparedAppleApp(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: DeployMaterializedAppInput,
  signal: AbortSignal,
  install?: AppDeploymentInstaller,
): Promise<AppDeploymentResult> {
  let result: AppDeploymentResult = {};
  if (install) result = await install(input.artifact, signal);
  else await installAppleApp(host, device, input.artifact.installablePath, signal);
  const bundleId = result.bundleId ?? input.artifact.bundleId;
  const appName = result.appName ?? input.artifact.appName;
  const launchTarget = result.launchTarget ?? bundleId;
  return {
    ...result,
    ...(bundleId ? { bundleId } : {}),
    ...(appName ? { appName } : {}),
    ...(launchTarget ? { launchTarget } : {}),
  };
}

async function installAppleApp(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  installablePath: string,
  signal: AbortSignal,
): Promise<void> {
  await ensureAppleReady(host, device, signal);
  await runAppleTool(
    host,
    device.kind === 'simulator'
      ? {
          tool: 'simctl',
          args: scopeSimctlArgsForDevice(device, ['install', device.id, installablePath]),
          timeoutMs: IOS_DEVICE_INSTALL_TIMEOUT_MS,
        }
      : {
          tool: 'devicectl',
          args: ['device', 'install', 'app', '--device', device.id, installablePath],
          timeoutMs: IOS_DEVICE_INSTALL_TIMEOUT_MS,
        },
    signal,
    'Apple app install failed',
  );
}

async function uninstallAppleApp(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  bundleId: string,
  signal: AbortSignal,
): Promise<void> {
  await ensureAppleReady(host, device, signal);
  await runAppleTool(
    host,
    device.kind === 'simulator'
      ? {
          tool: 'simctl',
          args: scopeSimctlArgsForDevice(device, ['uninstall', device.id, bundleId]),
          timeoutMs: IOS_APP_UNINSTALL_TIMEOUT_MS,
        }
      : {
          tool: 'devicectl',
          args: ['device', 'uninstall', 'app', '--device', device.id, bundleId],
          timeoutMs: IOS_APP_UNINSTALL_TIMEOUT_MS,
        },
    signal,
    `Apple app uninstall failed for ${bundleId}`,
    {
      // devicectl exits 0 for an absent app, and says "not found" for a missing phone.
      tolerate: (result) =>
        device.kind === 'simulator' &&
        isMissingAppErrorOutput(`${result.stdout}\n${result.stderr}`.toLowerCase()),
    },
  );
}

async function pullAppleAppGroupFile(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: PullAppGroupFileInput,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const { normalizeAppGroupRemotePath, validateAppGroupId } =
    await import('../core/app-group-files.ts');
  const appGroup = validateAppGroupId(input.appGroup);
  const remotePath = normalizeAppGroupRemotePath(input.remotePath);
  const bundleId = input.appBundleId?.trim();
  if (!bundleId || bundleId.startsWith('-') || bundleId.includes('\0')) {
    throw new AppError(
      'INVALID_ARGS',
      device.kind === 'simulator'
        ? 'pull requires --app <bundle-id> for an iOS simulator.'
        : 'pull requires --app <bundle-id> (or an active session app) for an iOS device.',
    );
  }
  if (device.kind === 'simulator') {
    await (
      await import('../core/simulator-files.ts')
    ).copySimulatorFileToHost({
      device,
      bundleId,
      containerType: appGroup,
      sourcePath: remotePath,
      destinationPath: input.outPath,
      timeoutMs: IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS,
      signal,
    });
    return;
  }
  const { verifyIosDeviceAppGroupMembership } = await import('../core/devicectl.ts');
  await verifyIosDeviceAppGroupMembership(device, bundleId, appGroup, {
    timeoutMs: IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS,
    signal,
  });
  await (
    await import('../core/physical-device-files.ts')
  ).copyCoreDeviceRunnerFile(
    device,
    remotePath,
    input.outPath,
    host.hostEnvironment.env,
    IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS,
    { domain: 'appGroupDataContainer', domainIdentifier: appGroup, signal },
  );
}

async function pushAppleNotification(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: PushNotificationInput,
  signal: AbortSignal,
): Promise<void> {
  if (device.kind !== 'simulator') {
    throw new AppError('UNSUPPORTED_OPERATION', 'Apple push notifications require a simulator');
  }
  await ensureAppleReady(host, device, signal);
  const payload = await host.temporaryFiles.create({
    prefix: 'agent-device-ios-push-',
    suffix: '.apns',
  });
  try {
    await payload.writeText(`${JSON.stringify(input.payload)}\n`);
    const staged = await resolveAppleToolProvider().simulatorFiles.stageFile(payload.path, signal);
    try {
      await runAppleTool(
        host,
        {
          tool: 'simctl',
          args: scopeSimctlArgsForDevice(device, ['push', device.id, input.appId, staged.path]),
        },
        signal,
        'Apple push notification failed',
      );
    } finally {
      await staged[Symbol.asyncDispose]();
    }
  } finally {
    await payload[Symbol.asyncDispose]();
  }
}

/** simctl refuses a file whose name has no photo or video extension, so it gets a copy that has one. */
async function addSimulatorMedia(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  media: AddMediaInput,
  signal: AbortSignal,
): Promise<AddMediaResult> {
  const name = new StringDecoder().write(Buffer.from(media.name).subarray(0, MAX_MEDIA_NAME_BYTES));
  const directory = await makeHostTemporaryDirectory('agent-device-ios-media-');
  try {
    const copy = path.join(directory, `${name}.${media.extension}`);
    await copyHostFile(media.path, copy);
    const deadline = Deadline.fromTimeoutMs(IOS_SIMULATOR_ADD_MEDIA_TIMEOUT_MS);
    const staged = await resolveAppleToolProvider().simulatorFiles.stageFile(
      copy,
      signal,
      deadline.remainingMs(),
    );
    try {
      await runAppleTool(
        host,
        {
          tool: 'simctl',
          args: scopeSimctlArgsForDevice(device, ['addmedia', device.id, staged.path]),
          timeoutMs: Math.max(1, deadline.remainingMs()),
        },
        signal,
        `Adding the ${media.kind} to the simulator failed`,
      );
      return { fileName: path.basename(staged.path) };
    } finally {
      await staged[Symbol.asyncDispose]();
    }
  } finally {
    await removeHostDirectory(directory);
  }
}

/**
 * The one request path this module uses to run a tolerated Apple tool call: it forces
 * `allowFailure`, then guards the result itself through `requireExecSuccess` so a non-zero
 * exit always throws the same COMMAND_FAILED shape as every other exec call site, with the
 * caller's curated message. A devicectl failure gets the same Developer Mode,
 * developer-disk-image, and pairing hints the other devicectl call sites attach. `tolerate`
 * lets a caller accept a specific non-zero result (a simulator uninstall's "already missing" case)
 * without losing that guard for every other outcome.
 */
async function runAppleTool(
  host: PlatformRuntimeHost,
  request: AppleToolRequest,
  signal: AbortSignal,
  message: string,
  options?: Readonly<{ tolerate?: (result: HostCommandResult) => boolean }>,
): Promise<HostCommandResult> {
  const result = await host.appleTools.run({ ...request, allowFailure: true }, signal);
  if (options?.tolerate?.(result)) return result;
  return requireExecSuccess(result, message, (failed) => ({
    cmd: 'xcrun',
    args: [request.tool, ...request.args],
    ...(request.tool === 'devicectl'
      ? {
          hint: resolveIosDevicectlHint(failed.stdout, failed.stderr) ?? IOS_DEVICECTL_DEFAULT_HINT,
        }
      : {}),
  }));
}

function appleDeployFact(device: DeviceInfo): RuntimeOperationFact {
  if (!isSupportedAppleDeploymentLeaf(device)) return unsupportedLeaf;
  if (device.kind !== 'simulator' && device.kind !== 'device') return unsupportedKind;
  if (device.kind === 'device' && device.iosPhysicalDeviceBackend === 'xctest') {
    return coreDeviceRequired;
  }
  return available;
}

function applePushFact(device: DeviceInfo): RuntimeOperationFact {
  if (!isSupportedAppleDeploymentLeaf(device)) return unsupportedLeaf;
  return device.kind === 'simulator' ? available : simulatorOnly;
}

function appleMediaFact(device: DeviceInfo): RuntimeOperationFact {
  if (!isHandheldAppleDevice(device)) return unsupportedLeaf;
  return device.kind === 'simulator' ? available : mediaSimulatorOnly;
}

function isSupportedAppleDeploymentLeaf(device: DeviceInfo): boolean {
  return isIosFamily(device);
}
