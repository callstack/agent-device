import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
} from '@agent-device/contracts/platform-runtime-operations';
import {
  unavailableFact,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import { isHandheldAppleSimulator, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  awaitLimrunDeploymentOperation,
  type LimrunRequestOperationDrain,
} from './request-cancellation.ts';
import { isSupportedLimrunRuntimeDevice } from './runtime-device.ts';

const available = Object.freeze({ available: true } as const);
const deploymentUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason,
  'The Limrun provider session is no longer active for this device.',
);
const pushUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Limrun push requires an iPhone or iPad simulator or an Android emulator.',
);
const pullUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Limrun App Group pulls require an iPhone or iPad simulator.',
);
const mediaUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'media add is not available on Limrun devices.',
);
export type LimrunAppDeploymentRuntimeOptions = Readonly<{
  host: PlatformRuntimeHost;
  ownsDevice(device: DeviceInfo): boolean;
  isSessionActive?(device: DeviceInfo): boolean;
  bindDeployment?(
    device: DeviceInfo,
    signal: AbortSignal,
    operationDrain?: LimrunRequestOperationDrain,
  ): Promise<Partial<PlatformRuntimeOperations>>;
}>;

export function limrunAppDeploymentFacts(
  options: LimrunAppDeploymentRuntimeOptions,
  device: DeviceInfo,
) {
  const sessionActive = options.isSessionActive?.(device) ?? options.ownsDevice(device);
  const deployment =
    isSupportedLimrunRuntimeDevice(device) && sessionActive && options.bindDeployment
      ? available
      : deploymentUnavailable;
  return Object.freeze({
    deployApp: deployment,
    materializeAppSource: deployment,
    deployMaterializedApp: deployment,
    uninstallApp: deployment,
    sendPushNotification:
      isHandheldAppleSimulator(device) || device.platform === 'android'
        ? deployment
        : sessionActive
          ? pushUnavailable
          : deploymentUnavailable,
    pullAppGroupFile: isHandheldAppleSimulator(device)
      ? deployment
      : sessionActive
        ? pullUnavailable
        : deploymentUnavailable,
    addMedia: sessionActive ? mediaUnavailable : deploymentUnavailable,
  });
}

export function createLimrunAppDeploymentOperations(
  options: LimrunAppDeploymentRuntimeOptions,
  device: DeviceInfo,
  signal: AbortSignal,
  operationDrain?: LimrunRequestOperationDrain,
): Partial<PlatformRuntimeOperations> {
  const facts = limrunAppDeploymentFacts(options, device);
  if (!facts.deployApp.available) return {};
  const bind = options.bindDeployment!;
  const load = async () => {
    signal.throwIfAborted();
    const {
      deployApp,
      materializeAppSource,
      deployMaterializedApp,
      uninstallApp,
      sendPushNotification,
      pullAppGroupFile,
    } = await bind(device, signal, operationDrain);
    if (!deployApp || !materializeAppSource || !deployMaterializedApp || !uninstallApp) {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'The Limrun provider session is no longer active.',
      );
    }
    return {
      deployApp,
      materializeAppSource,
      deployMaterializedApp,
      uninstallApp,
      sendPushNotification,
      pullAppGroupFile,
    };
  };
  return {
    ...(facts.sendPushNotification.available
      ? {
          sendPushNotification: async (
            input: import('@agent-device/contracts/app-deployment-runtime').PushNotificationInput,
          ) => {
            const operation = (await load()).sendPushNotification;
            if (!operation)
              throw new AppError('UNSUPPORTED_OPERATION', 'Limrun push operation is unavailable');
            return await operation(input);
          },
        }
      : {}),
    ...(facts.pullAppGroupFile.available
      ? {
          pullAppGroupFile: async (
            input: import('@agent-device/contracts/app-deployment-runtime').PullAppGroupFileInput,
          ) => {
            const operation = (await load()).pullAppGroupFile;
            if (!operation) throw new AppError('UNSUPPORTED_OPERATION', 'Limrun pull unavailable');
            await operation(input);
          },
        }
      : {}),
    deployApp: async (input) =>
      awaitLimrunDeploymentOperation(operationDrain, (await load()).deployApp(input), signal),
    materializeAppSource: async (input) => (await load()).materializeAppSource(input),
    deployMaterializedApp: async (input) => (await load()).deployMaterializedApp(input),
    uninstallApp: async (input) => (await load()).uninstallApp(input),
  };
}
