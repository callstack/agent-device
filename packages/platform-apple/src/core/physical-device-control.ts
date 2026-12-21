import type { ScreenshotCaptureFacts } from '@agent-device/contracts/interactor-types';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { AppError } from '@agent-device/kernel/errors';
import { execFailureDetails } from '@agent-device/host-kit/command';
import type { AppsFilter } from '@agent-device/contracts/device';
import type { IosAppInfo, IosDeviceAppProcesses } from './app-info.ts';
import {
  listCoreDeviceApps,
  resolveCoreDeviceAppProcesses,
  terminateCoreDeviceApp,
} from './physical-device-apps.ts';
import {
  ensureCoreDeviceReady,
  launchCoreDeviceApp,
  readIosDeviceReadiness,
  resolveCoreDeviceTunnelIp,
} from './physical-device-coredevice.ts';
import type { AppGroupFileCopyRequest } from './app-group-files.ts';
import { copyCoreDeviceAppGroupFile, copyCoreDeviceRunnerFile } from './physical-device-files.ts';
import {
  IOS_DEVICE_READY_COMMAND_TIMEOUT_BUFFER_MS,
  IOS_DEVICE_READY_TIMEOUT_MS,
} from './physical-device-constants.ts';
import {
  captureCoreDeviceScreenshot,
  captureXctestDeviceScreenshot,
  type IosPhysicalDeviceScreenshotOptions,
} from './physical-device-screenshot.ts';
import { runXcrun } from './tool-provider.ts';
import type {
  AppleRunnerCommandExecutor,
  AppleRunnerCommandOptions,
  IosDeviceReadiness,
  IosPhysicalDeviceBackend,
  IosPhysicalDeviceRunnerControl,
} from '@agent-device/apple-runner';

type IosPhysicalDeviceLaunchOptions = {
  payloadUrl?: string;
  launchArgs?: string[];
  runnerOptions?: AppleRunnerCommandOptions;
  runRunnerCommand: AppleRunnerCommandExecutor;
};

export type IosPhysicalDeviceControl = IosPhysicalDeviceRunnerControl & {
  ensureReady(device: DeviceInfo, signal?: AbortSignal): Promise<void>;
  /** `signal` cancels the caller: an aborted signal launches nothing, an in-flight abort ends the read. */
  listApps(device: DeviceInfo, filter: AppsFilter, signal?: AbortSignal): Promise<IosAppInfo[]>;
  launchApp(
    device: DeviceInfo,
    bundleId: string,
    options: IosPhysicalDeviceLaunchOptions,
  ): Promise<void>;
  terminateApp(
    device: DeviceInfo,
    bundleId: string,
    options: {
      runnerOptions?: AppleRunnerCommandOptions;
      runRunnerCommand: AppleRunnerCommandExecutor;
    },
  ): Promise<void>;
  resolveAppProcesses(device: DeviceInfo, bundleId: string): Promise<IosDeviceAppProcesses>;
  captureScreenshot(
    device: DeviceInfo,
    outPath: string,
    options: IosPhysicalDeviceScreenshotOptions,
  ): Promise<ScreenshotCaptureFacts>;
  copyRunnerFile(
    device: DeviceInfo,
    remotePath: string,
    outPath: string,
    env: Readonly<EnvMap>,
    timeoutMs?: number,
  ): Promise<void>;
  copyAppGroupFile(device: DeviceInfo, request: AppGroupFileCopyRequest): Promise<void>;
};

const CONTROLS: Record<IosPhysicalDeviceBackend, IosPhysicalDeviceControl> = {
  coredevice: {
    backend: 'coredevice',
    ensureReady: ensureCoreDeviceReady,
    listApps: listCoreDeviceApps,
    launchApp: launchCoreDeviceApp,
    terminateApp: async (device, bundleId) => await terminateCoreDeviceApp(device, bundleId),
    resolveAppProcesses: resolveCoreDeviceAppProcesses,
    captureScreenshot: captureCoreDeviceScreenshot,
    copyRunnerFile: copyCoreDeviceRunnerFile,
    copyAppGroupFile: copyCoreDeviceAppGroupFile,
    resolveTunnel: async (device, timeoutBudgetMs) => ({
      tunnelIp: await resolveCoreDeviceTunnelIp(device, timeoutBudgetMs),
    }),
    readDeviceReadiness: readIosDeviceReadiness,
  },
  xctest: {
    backend: 'xctest',
    ensureReady: ensureXctestDeviceReady,
    listApps: rejectXctestAppInventory,
    launchApp: launchXctestDeviceApp,
    terminateApp: terminateXctestDeviceApp,
    resolveAppProcesses: rejectXctestProcessLookup,
    captureScreenshot: captureXctestDeviceScreenshot,
    copyRunnerFile: rejectXctestRunnerFileCopy,
    copyAppGroupFile: rejectXctestAppGroupFileCopy,
    resolveTunnel: rejectXctestTunnelLookup,
    readDeviceReadiness: readXctestDeviceReadiness,
  },
};

export function resolveIosPhysicalDeviceControl(device: DeviceInfo): IosPhysicalDeviceControl {
  return CONTROLS[device.iosPhysicalDeviceBackend === 'xctest' ? 'xctest' : 'coredevice'];
}

async function rejectXctestAppInventory(device: DeviceInfo): Promise<never> {
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    'App inventory is unavailable on this XCTest-backed physical iOS device.',
    {
      deviceId: device.id,
      backend: 'xctest',
      hint: 'Use an installed app bundle ID when opening the device.',
    },
  );
}

async function rejectXctestProcessLookup(device: DeviceInfo): Promise<never> {
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    'Process lookup is unavailable on this XCTest-backed physical iOS device.',
    {
      deviceId: device.id,
      backend: 'xctest',
      hint: 'Use a CoreDevice-backed iOS device for performance sampling.',
    },
  );
}

async function rejectXctestTunnelLookup(device: DeviceInfo): Promise<never> {
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    'XCTest-backed physical iOS devices have no CoreDevice tunnel.',
    {
      deviceId: device.id,
      backend: 'xctest',
      hint: 'Connect the device by cable so it is reachable through usbmux.',
    },
  );
}

async function readXctestDeviceReadiness(device: DeviceInfo): Promise<IosDeviceReadiness> {
  return {
    available: false,
    reason: 'device_readiness_unreadable',
    hint: `This device is driven through XCTest (device ${device.id}), which does not report Developer Mode or developer disk image state. Check the device's own Settings if development tooling fails to start on it.`,
  };
}

async function rejectXctestRunnerFileCopy(
  device: DeviceInfo,
  _remotePath: string,
  _outPath: string,
  _env: Readonly<EnvMap>,
): Promise<never> {
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    'Runner file copy is unavailable on this XCTest-backed physical iOS device.',
    {
      deviceId: device.id,
      backend: 'xctest',
    },
  );
}

async function rejectXctestAppGroupFileCopy(
  device: DeviceInfo,
  request: AppGroupFileCopyRequest,
): Promise<never> {
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    'App Group file copy is unavailable on this XCTest-backed physical iOS device.',
    {
      deviceId: device.id,
      backend: 'xctest',
      appGroup: request.appGroup,
      hint: 'Use a CoreDevice-backed iOS device to pull files from an App Group container.',
    },
  );
}

async function ensureXctestDeviceReady(device: DeviceInfo, signal?: AbortSignal): Promise<void> {
  const timeoutSeconds = Math.max(1, Math.ceil(IOS_DEVICE_READY_TIMEOUT_MS / 1000));
  const args: ['xcdevice', ...string[]] = [
    'xcdevice',
    'wait',
    '--both',
    `--timeout=${timeoutSeconds}`,
    device.id,
  ];
  const result = await runXcrun(args, {
    allowFailure: true,
    signal,
    timeoutMs: IOS_DEVICE_READY_TIMEOUT_MS + IOS_DEVICE_READY_COMMAND_TIMEOUT_BUFFER_MS,
  });
  if (result.exitCode === 0) return;
  throw new AppError(
    'COMMAND_FAILED',
    'iOS device is not ready for XCTest automation',
    execFailureDetails(result, {
      cmd: 'xcrun',
      args,
      deviceId: device.id,
      backend: 'xctest',
      hint: 'Keep the device unlocked, trusted, connected, and visible in `xcrun xcdevice list`, then retry.',
    }),
  );
}

async function launchXctestDeviceApp(
  device: DeviceInfo,
  bundleId: string,
  options: IosPhysicalDeviceLaunchOptions,
): Promise<void> {
  if (options.payloadUrl || (options.launchArgs && options.launchArgs.length > 0)) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'XCTest-backed physical iOS devices do not support deep links or launch arguments during open.',
      {
        deviceId: device.id,
        backend: 'xctest',
        hint: 'Open the installed app by bundle ID without a URL or --launch-args.',
      },
    );
  }
  await options.runRunnerCommand(
    device,
    { command: 'activate', appBundleId: bundleId },
    options.runnerOptions ?? {},
  );
}

async function terminateXctestDeviceApp(
  device: DeviceInfo,
  bundleId: string,
  options: {
    runnerOptions?: AppleRunnerCommandOptions;
    runRunnerCommand: AppleRunnerCommandExecutor;
  },
): Promise<void> {
  await options.runRunnerCommand(
    device,
    { command: 'terminate', appBundleId: bundleId },
    options.runnerOptions ?? {},
  );
}
