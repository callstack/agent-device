import type { DeviceInfo, Platform } from '@agent-device/kernel/device';
import { AppError, DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import type {
  AppLogProcessCommand,
  AppLogProcessStart,
  AppLogProcessTransport,
  AppLogRuntimeHost,
  AppLogRuntimeOperations,
  AppLogSessionArtifacts,
  AppLogStartInput,
  AppLogStartResult,
} from '@agent-device/contracts/app-log-runtime';
import {
  type DeviceBinding,
  type DeviceRuntimeOwner,
  type RuntimeFacts,
  type RuntimeOwnerRef,
  localRuntimeOwner,
  sameRuntimeOwner,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import type {
  DurableDescriptorCodec,
  DurableResourceEnvelope,
} from '@agent-device/contracts/durable-resource-envelope';
import type { HostCommandRequest } from '@agent-device/contracts/platform-runtime-host';
import type { LogBackend } from '@agent-device/contracts/observability';
import { createAppLogRecoveryOperations, createAppLogStartResult } from './app-log-runtime.ts';
import {
  cleanupManagedAppLogProcess,
  reattachCleanupOnlyAppLogProcess,
} from './app-log-process-recovery.ts';
import { createPidScopedAppLogProcess } from './app-log-pid-process.ts';
import {
  appLogSessionArtifactsMatch,
  assertAppLogSessionArtifacts,
} from './app-log-session-artifacts.ts';

type PidScopedDescriptorPaths = Readonly<{
  outputPath: string;
  pidPath: string;
  lifetimeId?: string;
}>;

export type PidScopedAppLogRuntimeContext = Readonly<{
  host: AppLogRuntimeHost;
  device: DeviceInfo;
  signal: AbortSignal;
}>;

export type PidScopedAppLogStartContext = PidScopedAppLogRuntimeContext &
  Readonly<{
    input: AppLogStartInput;
    artifacts: AppLogSessionArtifacts;
    transport: AppLogProcessTransport;
  }>;

export type PidScopedAppLogProcessPlan = Readonly<{
  resolvePid(signal?: AbortSignal): Promise<string>;
  /**
   * The command for one application PID. Async so a family can resolve the executable it names on the
   * same per-call route it spawns with, rather than caching a resolution made when start began.
   */
  command(pid: string): AppLogProcessCommand | Promise<AppLogProcessCommand>;
  /**
   * Routes this family's stream somewhere other than the runtime host's own process transport, and
   * runs the `command` this plan mints there. A family whose command needs a toolchain environment
   * the host does not name (a managed platform's setup host, which prepares its documented roots)
   * names its own route. Availability still comes from the selected transport.
   */
  start?: AppLogProcessStart;
}>;

type PidScopedAppLogEnvelopeInput<Descriptor extends PidScopedDescriptorPaths> = Readonly<{
  input: AppLogStartInput;
  device: DeviceInfo;
  owner: RuntimeOwnerRef;
  descriptor: Descriptor;
}>;

export type PidScopedAppLogRuntimeOptions<
  Family extends Platform,
  Descriptor extends PidScopedDescriptorPaths,
> = Readonly<{
  family: Family;
  /** The owner its envelopes name for recovery; the local family owner when absent. */
  owner?: RuntimeOwnerRef;
  backend: LogBackend;
  label: string;
  codec: DurableDescriptorCodec<Descriptor, 'app-log'>;
  startUnavailableHint: string;
  cleanupFailureMessage: string;
  doctor(
    context: PidScopedAppLogRuntimeContext,
    appBundleId: string | undefined,
  ): ReturnType<AppLogRuntimeOperations['appLogDoctor']>;
  validateStart?(context: PidScopedAppLogStartContext): void;
  process(context: PidScopedAppLogStartContext): Promise<PidScopedAppLogProcessPlan>;
  descriptor(input: {
    artifacts: AppLogSessionArtifacts;
    lifetimeId: string;
    transport: AppLogProcessTransport;
    device: DeviceInfo;
  }): Descriptor;
  envelope(input: PidScopedAppLogEnvelopeInput<Descriptor>): DurableResourceEnvelope<'app-log'>;
}>;

const available = Object.freeze({ available: true } as const);

export async function resolveFirstNumericAppLogPid(
  host: AppLogRuntimeHost,
  request: HostCommandRequest,
  signal?: AbortSignal,
): Promise<string> {
  return firstNumericAppLogPid((await host.commands.run(request, signal)).stdout);
}

/**
 * The first PID a device answers to an app lookup, or empty when the answer is not one. A family that
 * runs the lookup on its own command route reads its answer through this so both routes judge a
 * blank, a truncated, or an error-text answer the same way.
 */
export function firstNumericAppLogPid(stdout: string): string {
  const pid = stdout.trim().split(/\s+/)[0] ?? '';
  return /^\d+$/.test(pid) ? pid : '';
}

/** Owns binding, facts, canonical artifacts, process lifecycle, and cleanup-only recovery. */
export function createPidScopedAppLogRuntimeOwner<
  Family extends Platform,
  Descriptor extends PidScopedDescriptorPaths,
>(
  host: AppLogRuntimeHost,
  options: PidScopedAppLogRuntimeOptions<Family, Descriptor>,
): DeviceRuntimeOwner<AppLogRuntimeOperations> {
  const owner = options.owner ?? localRuntimeOwner(options.family);
  return Object.freeze({
    owner,
    ownsDevice: (device) => device.platform === options.family,
    inspectFacts: async (device) => {
      const transport = await host.processTransports.resolve(device);
      return createFacts(device, transport, owner, options);
    },
    bind: async (request) => {
      if (request.intent.kind === 'exact-owner' && !sameRuntimeOwner(request.intent.owner, owner)) {
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          `${options.label} app-log owner identity does not match`,
        );
      }
      if (request.device.platform !== options.family) {
        throw new AppError(
          'UNSUPPORTED_PLATFORM',
          `${options.label} app-log owner cannot bind ${request.device.platform}`,
        );
      }
      const transport = await host.processTransports.resolve(request.device);
      return createBinding(host, request.device, request.scope.signal, transport, owner, options);
    },
    shutdown: async () => undefined,
  });
}

function createBinding<Family extends Platform, Descriptor extends PidScopedDescriptorPaths>(
  host: AppLogRuntimeHost,
  device: DeviceInfo,
  signal: AbortSignal,
  transport: AppLogProcessTransport,
  owner: RuntimeOwnerRef,
  options: PidScopedAppLogRuntimeOptions<Family, Descriptor>,
): DeviceBinding<AppLogRuntimeOperations> {
  const recovery = createAppLogRecoveryOperations({
    codec: options.codec,
    reattach: async (descriptor, context) => {
      if (!appLogSessionArtifactsMatch(host, context.sessionId, descriptor)) {
        return {
          status: 'unreattachable',
          reason: DURABLE_RESOURCE_REASONS.descriptorInvalid.reason,
          message: `${options.label} app-log descriptor paths do not match the owning session`,
        };
      }
      return await reattachCleanupOnlyAppLogProcess(host, descriptor.pidPath);
    },
    cleanup: async (descriptor, context) => {
      if (!appLogSessionArtifactsMatch(host, context.sessionId, descriptor)) {
        return {
          status: 'cleanup-pending',
          reason: DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
          message: `${options.label} app-log descriptor paths do not match the owning session`,
        } as const;
      }
      return await cleanupManagedAppLogProcess(host, descriptor.pidPath);
    },
  });
  const operations: DeviceBinding<AppLogRuntimeOperations>['operations'] = Object.freeze({
    appLogInspect: async () => ({ backend: options.backend }),
    appLogDoctor: async ({ appBundleId }) =>
      await options.doctor({ host, device, signal }, appBundleId),
    ...(transport.start
      ? {
          appLogStart: async (input: AppLogStartInput) =>
            await startPidScopedAppLogs(host, device, signal, transport, owner, input, options),
        }
      : {}),
    ...recovery,
  });
  return Object.freeze({
    device,
    owner,
    facts: createFacts(device, transport, owner, options),
    operations,
    [Symbol.asyncDispose]: async () => undefined,
  });
}

function createFacts<Family extends Platform, Descriptor extends PidScopedDescriptorPaths>(
  device: DeviceInfo,
  transport: AppLogProcessTransport,
  owner: RuntimeOwnerRef,
  options: PidScopedAppLogRuntimeOptions<Family, Descriptor>,
): RuntimeFacts<AppLogRuntimeOperations> {
  const start = transport.start
    ? available
    : ({
        available: false,
        reason: PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason,
        hint: options.startUnavailableHint,
      } as const);
  return Object.freeze({
    device: {
      family: options.family,
      kind: device.kind,
      ...(device.target === undefined ? {} : { target: device.target }),
      providerMode: owner.kind === 'provider-runtime' ? owner.kind : transport.mode,
    },
    operations: {
      appLogInspect: available,
      appLogDoctor: available,
      appLogStart: start,
      appLogReattach: available,
      appLogCleanup: available,
    },
  });
}

async function startPidScopedAppLogs<
  Family extends Platform,
  Descriptor extends PidScopedDescriptorPaths,
>(
  host: AppLogRuntimeHost,
  device: DeviceInfo,
  signal: AbortSignal,
  transport: AppLogProcessTransport,
  owner: RuntimeOwnerRef,
  input: AppLogStartInput,
  options: PidScopedAppLogRuntimeOptions<Family, Descriptor>,
): Promise<AppLogStartResult> {
  if (!transport.start) {
    throw new AppError('UNSUPPORTED_OPERATION', options.startUnavailableHint);
  }
  assertAppLogSessionArtifacts(host, input);
  const artifacts = host.artifacts.resolveSession(input.sessionId, input.lifetimeId);
  const context = { host, device, signal, input, artifacts, transport } as const;
  options.validateStart?.(context);
  signal.throwIfAborted();
  const plan = await options.process(context);
  signal.throwIfAborted();
  const handle = await createPidScopedAppLogProcess({
    host,
    backend: options.backend,
    outputPath: artifacts.outputPath,
    pidPath: artifacts.pidPath,
    // The plan owns its route when its commands need an environment the runtime host does not name.
    processStart: plan.start ?? transport.start,
    setupSignal: signal,
    resolvePid: plan.resolvePid,
    command: plan.command,
    cleanupFailureMessage: options.cleanupFailureMessage,
  });
  const descriptor = options.descriptor({
    artifacts,
    lifetimeId: input.lifetimeId,
    transport,
    device,
  });
  return createAppLogStartResult(handle, options.envelope({ input, device, owner, descriptor }));
}
