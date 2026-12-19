import { resolveCommandAndroidAvdSelection } from '../../core/daemon-command-registry.ts';
import { composeAndroidEmulatorLaunchStop } from '../android-emulator-launch-stop.ts';
import { requestCwd } from '../../core/context.ts';
import { INSTALL_SOURCE_DEPLOY_LEDGER_RESERVE_MS } from '@agent-device/command-registry/timeout-policy';
import { getRequestDeadlineMs } from '@agent-device/host-kit/request';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { EnvMap } from '@agent-device/kernel/source-value';
import type { DaemonPlatformServices } from '../../core/platform-services.ts';
import type {
  AppDeploymentResult,
  MaterializedAppSource,
} from '@agent-device/contracts/app-deployment-runtime';
import type { CommandFlags } from '@agent-device/contracts/command';
import { readyMaterializeAndDeployAppUse } from '@agent-device/contracts/app-deployment-runtime-plan';
import {
  isIosFamily,
  matchesPlatformSelector,
  publicPlatformString,
} from '@agent-device/kernel/device';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import {
  cleanupRetainedMaterializedPaths,
  retainMaterializedPaths,
  resolveMaterializedPathRetentionMs,
  type RetainedMaterializedPaths,
} from '../materialized-path-registry.ts';
import { expireRefFrame } from '../../core/ref-frame.ts';
import { resolveInstallSource } from '../install-source-resolution.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../core/request-runtime-binding.ts';
import { SessionStore } from '../../core/session-store.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import type { SessionState } from '../../core/session-state.ts';
import { resolveInstallFromSourceResultTarget } from '@agent-device/contracts/deploy-result-target';
import { withSuccessText } from '@agent-device/kernel/success-text';
import { recordSessionAction } from '../../core/session-action-recorder.ts';
import { resolveCommandDevice } from '../../resources/session-device-resolution.ts';
import {
  requireRuntimeBinding,
  requireRuntimeFacts,
  unavailableRuntimeOperationResponse,
} from '../../core/session-runtime-admission.ts';

type Retention = Readonly<{ enabled: false } | { enabled: true; ttlMs: number }>;
type InstallFromSourceResult = Readonly<{
  appName?: string;
  bundleId?: string;
  packageName?: string;
  launchTarget: string;
  archivePath?: string;
  installablePath?: string;
  materializationId?: string;
  materializationExpiresAt?: string;
}>;

export async function handleInstallFromSourceDeploymentCommand(params: {
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
  deviceShutdownDenied?: boolean;
}): Promise<DaemonResponse> {
  const { req, sessionName, sessionStore } = params;
  const ref = sessionStore.lookup(sessionName);
  const session = ref?.session;
  let resolvedSource: ReturnType<typeof resolveInstallSource> | undefined;
  let materialized: MaterializedAppSource | undefined;
  let retained: RetainedMaterializedPaths | undefined;
  try {
    const retention = resolveRetention(req);
    resolvedSource = resolveInstallSource(req);
    let device = await resolveInstallDevice(
      session,
      req,
      sessionStore.host.env,
      params.platformServices,
    );
    const facts = await requireRuntimeFacts(params.inspectFacts)(device);
    const unsupported =
      unavailableRuntimeOperationResponse('install_from_source', facts.operations.ensureReady) ??
      unavailableRuntimeOperationResponse(
        'install_from_source',
        facts.operations.materializeAppSource,
      ) ??
      unavailableRuntimeOperationResponse(
        'install_from_source',
        facts.operations.deployMaterializedApp,
      );
    if (unsupported) return unsupported;

    const bindDevice = requireRuntimeBinding(params.bindDevice);
    const readiness = await bindDevice(device, readyMaterializeAndDeployAppUse);
    device = await readiness.operations.ensureReady({
      // #4993: a source install that boots a stopped emulator settles a failed boot's launch
      // through the one stop that proves no other session or claim owns it before it signals.
      stopUnownedAndroidEmulatorLaunch: composeAndroidEmulatorLaunchStop({
        sessionStore,
        sessionName,
        workspace: requestCwd(req, sessionStore.host),
        deviceShutdownDenied: params.deviceShutdownDenied === true,
        launchedProcess: params.platformServices.launchedDeviceProcess,
      }),
    });
    const runtime = await bindDevice(device, readyMaterializeAndDeployAppUse);
    // #4441: a URL materialization must leave the deploy-ledger reserve inside the daemon's
    // source-install work budget, so its cutoff is the request's earliest registered deadline
    // (armed at admission on both daemon entry transports) less that reserve. It travels as data
    // on the input, and the materializer arms its own timer and labels its expiry with the armed
    // value; request cancellation stays on the binding's scope signal. The reserve covers only the
    // phases after materialization: readiness ran here already, and charging it again would arm a
    // zero-second cutoff on a cold-boot route. A local path source has no transfer, so the
    // materializer's standalone aggregate stays its only cap.
    const requestDeadlineMs =
      resolvedSource.source.kind === 'url' ? getRequestDeadlineMs(req.meta?.requestId) : undefined;
    materialized = await runtime.operations.materializeAppSource({
      source: resolvedSource.source,
      ...(requestDeadlineMs === undefined
        ? {}
        : {
            materializationDeadlineMs: requestDeadlineMs - INSTALL_SOURCE_DEPLOY_LEDGER_RESERVE_MS,
          }),
    });
    retained = await retainIfRequested({
      artifact: materialized,
      retention,
      req,
      session,
      sessionName,
    });
    // ADR 0014 side-effect seam: materialization is request-local, but deployment can
    // replace the visible app surface. Expire immediately before its sole bound dispatch,
    // so admission or materialization failures preserve refs while a dispatch rejection does not.
    if (ref) expireRefFrame(sessionStore.requireCurrent(ref));
    const deployment = await runtime.operations.deployMaterializedApp({ artifact: materialized });
    const result = buildInstallFromSourceResult(device, materialized, deployment, retained);
    const data = withSuccessText(
      result,
      `Installed: ${resolveInstallFromSourceResultTarget(result)}`,
    );
    recordSessionAction(sessionStore, ref, req, 'install_source', data, { positionals: [] });
    return { ok: true, data };
  } catch (error) {
    if (retained) {
      await cleanupRetainedMaterializedPaths(retained.materializationId, req.meta?.tenantId).catch(
        () => {},
      );
    }
    return { ok: false, error: normalizeError(error) };
  } finally {
    await cleanupInstallSources(materialized, resolvedSource);
  }
}

/** Runs both cleanups and rethrows the first failure. */
async function cleanupInstallSources(
  materialized: MaterializedAppSource | undefined,
  resolvedSource: ReturnType<typeof resolveInstallSource> | undefined,
): Promise<void> {
  let cleanupError: unknown;
  try {
    await materialized?.cleanup();
  } catch (error) {
    cleanupError = error;
  }
  try {
    resolvedSource?.cleanup();
  } catch (error) {
    cleanupError ??= error;
  }
  if (cleanupError !== undefined) throw cleanupError;
}

export async function handleReleaseMaterializedPathsCommand(params: {
  req: DaemonRequest;
}): Promise<DaemonResponse> {
  const { req } = params;
  try {
    const materializationId = req.meta?.materializationId?.trim();
    if (!materializationId) {
      throw new AppError('INVALID_ARGS', 'release_materialized_paths requires a materializationId');
    }
    await cleanupRetainedMaterializedPaths(materializationId, req.meta?.tenantId);
    return { ok: true, data: { released: true, materializationId } };
  } catch (error) {
    return { ok: false, error: normalizeError(error) };
  }
}

async function resolveInstallDevice(
  session: SessionState | undefined,
  req: DaemonRequest,
  env: EnvMap,
  platformServices: DaemonPlatformServices,
): Promise<SessionState['device']> {
  const flags = req.flags;
  const requestedPlatform = normalizePlatform(flags?.platform);
  if (session && requestedPlatform && !matchesPlatformSelector(session.device, requestedPlatform)) {
    throw new AppError(
      'INVALID_ARGS',
      `install_from_source requested platform ${requestedPlatform}, but session is bound to ${publicPlatformString(session.device)}`,
    );
  }
  if (!session && !requestedPlatform) {
    throw new AppError(
      'INVALID_ARGS',
      'install_from_source requires platform "ios" or "android" when no session is provided',
    );
  }
  // Retain the established session contract: an existing session is already the
  // selected target, so request-bound readiness can use it directly without
  // re-enumerating inventory or reaching the legacy readiness adapter.
  if (session) {
    return session.device;
  }
  return await resolveCommandDevice({
    session,
    req,
    env,
    androidAvdSelection: resolveCommandAndroidAvdSelection(req.command),
    platformServices,
  });
}

function normalizePlatform(
  value: CommandFlags['platform'] | undefined,
): 'ios' | 'android' | undefined {
  return value === 'ios' || value === 'android' ? value : undefined;
}

function resolveRetention(req: DaemonRequest): Retention {
  const enabled = req.meta?.retainMaterializedPaths === true;
  if (!enabled) return { enabled: false };
  return {
    enabled: true,
    ttlMs: resolveMaterializedPathRetentionMs(req.meta?.materializedPathRetentionMs),
  };
}

async function retainIfRequested(params: {
  artifact: MaterializedAppSource;
  retention: Retention;
  req: DaemonRequest;
  session: SessionState | undefined;
  sessionName: string;
}): Promise<RetainedMaterializedPaths | undefined> {
  if (!params.retention.enabled) return undefined;
  return await retainMaterializedPaths({
    archivePath: params.artifact.archivePath,
    installablePath: params.artifact.installablePath,
    tenantId: params.req.meta?.tenantId,
    sessionName: params.session ? params.sessionName : undefined,
    ttlMs: params.retention.ttlMs,
  });
}

function buildInstallFromSourceResult(
  device: SessionState['device'],
  artifact: MaterializedAppSource,
  deployment: AppDeploymentResult,
  retained: RetainedMaterializedPaths | undefined,
): InstallFromSourceResult {
  if (isIosFamily(device)) {
    return buildIosInstallFromSourceResult(artifact, deployment, retained);
  }
  return buildAndroidInstallFromSourceResult(artifact, deployment, retained);
}

function buildIosInstallFromSourceResult(
  artifact: MaterializedAppSource,
  deployment: AppDeploymentResult,
  retained: RetainedMaterializedPaths | undefined,
): InstallFromSourceResult {
  const bundleId = deployment.bundleId ?? artifact.bundleId;
  if (!bundleId) {
    throw new AppError(
      'COMMAND_FAILED',
      'Installed iOS app identity could not be resolved from the artifact',
    );
  }
  return {
    ...retainedFields(retained),
    bundleId,
    ...deploymentAppName(deployment, artifact),
    launchTarget: deployment.launchTarget ?? bundleId,
  };
}

function buildAndroidInstallFromSourceResult(
  artifact: MaterializedAppSource,
  deployment: AppDeploymentResult,
  retained: RetainedMaterializedPaths | undefined,
): InstallFromSourceResult {
  const packageName = deployment.packageName ?? deployment.launchTarget ?? artifact.packageName;
  if (!packageName) {
    throw new AppError(
      'COMMAND_FAILED',
      'Installed Android app identity could not be resolved from the artifact or device state',
    );
  }
  return {
    ...retainedFields(retained),
    packageName,
    ...deploymentAppName(deployment, artifact),
    launchTarget: deployment.launchTarget ?? packageName,
  };
}

function deploymentAppName(deployment: AppDeploymentResult, artifact: MaterializedAppSource) {
  const appName = deployment.appName ?? artifact.appName;
  return appName ? { appName } : {};
}

function retainedFields(retained: RetainedMaterializedPaths | undefined) {
  if (!retained) return {};
  return {
    ...(retained.archivePath ? { archivePath: retained.archivePath } : {}),
    installablePath: retained.installablePath,
    materializationId: retained.materializationId,
    materializationExpiresAt: retained.expiresAt,
  };
}
