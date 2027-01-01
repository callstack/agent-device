import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
} from '@agent-device/contracts/platform-runtime-operations';
import {
  type RuntimeOperationFact,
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
  'Limrun media add requires an iPhone or iPad simulator or an Android emulator.',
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
  const isHandheldSimulator = isHandheldAppleSimulator(device);
  const isMobile = isHandheldSimulator || device.platform === 'android';
  const deploymentOr = (supported: boolean, refusal: RuntimeOperationFact) =>
    supported || !sessionActive ? deployment : refusal;
  return Object.freeze({
    deployApp: deployment,
    materializeAppSource: deployment,
    deployMaterializedApp: deployment,
    uninstallApp: deployment,
    sendPushNotification: deploymentOr(isMobile, pushUnavailable),
    pullAppGroupFile: deploymentOr(isHandheldSimulator, pullUnavailable),
    addMedia: deploymentOr(isMobile, mediaUnavailable),
  });
}

export function createLimrunAppDeploymentOperations(
  options: LimrunAppDeploymentRuntimeOptions,
  device: DeviceInfo,
  signal: AbortSignal,
  operationDrain?: LimrunRequestOperationDrain,
): Partial<PlatformRuntimeOperations> {
  const facts = limrunAppDeploymentFacts(options, device);
  const bind = options.bindDeployment;
  if (!bind || !facts.deployApp.available) return {};
  const load = async () => {
    signal.throwIfAborted();
    const operations = await bind(device, signal, operationDrain);
    const { deployApp, materializeAppSource, deployMaterializedApp, uninstallApp } = operations;
    if (!deployApp || !materializeAppSource || !deployMaterializedApp || !uninstallApp) {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'The Limrun provider session is no longer active.',
      );
    }
    return {
      ...operations,
      deployApp,
      materializeAppSource,
      deployMaterializedApp,
      uninstallApp,
    };
  };
  const forward =
    <Input, Result>(
      command: string,
      select: (
        operations: Partial<PlatformRuntimeOperations>,
      ) => ((input: Input) => Promise<Result>) | undefined,
    ) =>
    async (input: Input): Promise<Result> => {
      const operation = select(await load());
      if (!operation)
        throw new AppError('UNSUPPORTED_OPERATION', `Limrun ${command} operation is unavailable`);
      return await operation(input);
    };
  return {
    ...(facts.sendPushNotification.available
      ? { sendPushNotification: forward('push', (bound) => bound.sendPushNotification) }
      : {}),
    ...(facts.pullAppGroupFile.available
      ? { pullAppGroupFile: forward('pull', (bound) => bound.pullAppGroupFile) }
      : {}),
    ...(facts.addMedia.available
      ? { addMedia: forward('media add', (bound) => bound.addMedia) }
      : {}),
    deployApp: async (input) =>
      awaitLimrunDeploymentOperation(operationDrain, (await load()).deployApp(input), signal),
    materializeAppSource: async (input) => (await load()).materializeAppSource(input),
    deployMaterializedApp: async (input) => (await load()).deployMaterializedApp(input),
    uninstallApp: async (input) => (await load()).uninstallApp(input),
  };
}
