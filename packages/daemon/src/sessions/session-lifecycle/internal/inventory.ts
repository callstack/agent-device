import { allowsHostDevice } from '../../../core/daemon-policy.ts';
import { resolveCommandAndroidAvdSelection } from '../../../core/daemon-command-registry.ts';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { resolveSessionRunnerLogPath } from '@agent-device/daemon-contracts/session-artifact-paths';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import { listRuntimeFactCommands } from '@agent-device/command-registry/registry';
import { commandIsAvailableFromFacts } from '@agent-device/command-registry/planned-operations';
import { listDeviceInventory } from '@agent-device/device-selection/device-inventory-context';
import {
  assertResolvedAppsFilter,
  type ProviderAppCatalog,
  type ProviderAppCatalogQuery,
} from '@agent-device/contracts/device';
import { asAppError } from '@agent-device/kernel/errors';
import {
  ownerHoldsNoLiveSession,
  unsupportedOperationResponse,
} from '../../../core/runtime-admission.ts';
import {
  requireRuntimeBinding,
  requireRuntimeFacts,
} from '../../../core/session-runtime-admission.ts';
import {
  isApplePlatform,
  isIosFamily,
  isAndroidAppSimulator,
  isMacOs,
  matchesPlatformSelector,
  publicPlatformString,
  resolveRequestAppleSimulatorSetPath,
  type DeviceInfo,
  type PlatformSelector,
} from '@agent-device/kernel/device';
import {
  resolveDeviceReadinessInput,
  resolveSortedAndroidSerialAllowlist,
} from '../../../core/device-readiness-input.ts';
import {
  deviceClaimOwnerCannotRelease,
  inspectDeviceClaimsAsync,
  canonicalLocalDeviceKey,
  deviceClaimIdentity,
  isClaimOfHostScopedDevice,
  type DeviceClaim,
} from '@agent-device/daemon-contracts/device-claims';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type { SessionRef } from '../../../core/session-state.ts';
import { SessionStore } from '../../../core/session-store.ts';
import {
  requireSessionOrExplicitSelector,
  resolveCommandDevice,
  selectorTargetsSessionDevice,
} from '../../../resources/session-device-resolution.ts';
import { claimOwnerVisible, createSessionVisibilityPredicate } from '../../session-routing.ts';
import type {
  BoundDeviceRuntime,
  RuntimeFacts,
  RuntimeOperationKey,
} from '@agent-device/contracts/platform-runtime';
import {
  type PlatformRuntimeOperations,
  appStateUse,
  appsRuntimeUse,
} from '@agent-device/contracts/platform-runtime-operations';
import { ensureAppsRuntimeReady, listAppsFromRuntime } from '../../../execution/apps-runtime.ts';
import { composeAndroidEmulatorLaunchStop } from '../../android-emulator-launch-stop.ts';
import { requestCwd } from '../../../core/context.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';
import { resolveLeaseScope } from '../../../core/lease-context.ts';
import {
  isDeviceAdmissionRefusal,
  resolveRequestSessionRef,
  type ResolveRequestSessionRef,
} from '../../request-admission.ts';
import { leaseProviderRequiringRuntime } from '@agent-device/contracts/lease-scope';
import { RUNTIME_OPERATION_NAMES } from '@agent-device/contracts/runtime-operation-names';
import { getRequestSignal } from '@agent-device/host-kit/request';

export type SessionInventoryCommandInput = Readonly<{
  host: HostEnvironment;
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  resolveSessionRef?: ResolveRequestSessionRef;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
  providerAppCatalog?: ProviderAppCatalog;
  /** This daemon's policy denies `device-shutdown`, so a failed boot's launch stop may not signal. */
  deviceShutdownDenied?: boolean;
}>;

export async function handleSessionInventoryCommands(
  params: SessionInventoryCommandInput,
): Promise<DaemonResponse | null> {
  const { req, sessionName, sessionStore } = params;
  switch (req.command) {
    case 'session_list':
      return sessionListInventoryResponse(req, sessionStore);
    case 'devices':
      return await devicesInventoryResponse(req, params.host.env, sessionStore);
    case 'capabilities':
      return await capabilitiesInventoryResponse(params);
    case 'apps':
      return await handleAppsInventory({
        env: params.host.env,
        req,
        sessionName,
        sessionStore,
        resolveSessionRef: params.resolveSessionRef,
        bindDevice: params.bindDevice,
        platformServices: params.platformServices,
        inspectFacts: params.inspectFacts,
        providerAppCatalog: params.providerAppCatalog,
        deviceShutdownDenied: params.deviceShutdownDenied,
      });
    default:
      return null;
  }
}

function sessionListInventoryResponse(
  req: DaemonRequest,
  sessionStore: SessionStore,
): DaemonResponse {
  const visibleToRequest = createSessionVisibilityPredicate(req);
  return {
    ok: true,
    data: {
      sessions: sessionStore
        .listRefs()
        .filter(
          (ref) =>
            visibleToRequest(ref.session) &&
            (!isAndroidAppSimulator(ref.session.device) || allowsHostDevice(req)),
        )
        .map((ref) => publicSessionInfo(ref, sessionStore)),
    },
  };
}

function publicSessionInfo({ address, session }: SessionRef, sessionStore: SessionStore) {
  const sessionStateDir = sessionStore.resolveSessionDir(address);
  return {
    name: session.name,
    address,
    sessionStateDir,
    runnerLogPath: resolveSessionRunnerLogPath(sessionStateDir),
    platform: publicPlatformString(session.device),
    ...(isApplePlatform(session.device.platform) && session.device.appleOs
      ? { appleOs: session.device.appleOs }
      : {}),
    target: session.device.target ?? 'mobile',
    surface: session.surface ?? 'app',
    device: session.device.name,
    id: session.device.id,
    device_id: session.device.id,
    kind: session.device.kind,
    ...publicDeviceDescription(session.device),
    createdAt: session.createdAt,
    ...(isApplePlatform(session.device.platform) &&
      !isMacOs(session.device) && {
        device_udid: session.device.id,
        ios_simulator_device_set: session.device.simulatorSetPath ?? null,
      }),
  };
}

async function devicesInventoryResponse(
  req: DaemonRequest,
  env: HostEnvironment['env'],
  sessionStore: SessionStore,
): Promise<DaemonResponse> {
  try {
    const claims = await blockingClaims(env);
    return {
      ok: true,
      data: {
        devices: (await resolveInventoryDevices(req, env)).map((device) => ({
          ...publicDeviceInfo(device),
          ...claimedByProjection(device, claims, req, sessionStore),
        })),
      },
    };
  } catch (error) {
    const appErr = asAppError(error);
    return {
      ok: false,
      error: {
        code: appErr.code,
        message: appErr.message,
        ...(appErr.details ? { details: appErr.details } : {}),
      },
    };
  }
}

async function blockingClaims(env: HostEnvironment['env']): Promise<DeviceClaim[]> {
  return (await inspectDeviceClaimsAsync({}, env)).flatMap((entry) =>
    entry.claim && !deviceClaimOwnerCannotRelease(entry.classification) ? [entry.claim] : [],
  );
}

function claimedByProjection(
  device: DeviceInfo,
  claims: DeviceClaim[],
  req: DaemonRequest,
  sessionStore: SessionStore,
): { claimedBy?: { session: string; workspace: string } } {
  const identity = deviceClaimIdentity(device);
  const deviceKey = canonicalLocalDeviceKey(identity);
  // A host whose app or web session devices are claimed is not free as a whole (ADR 0035).
  const claim =
    claims.find((candidate) => candidate.deviceKey === deviceKey) ??
    claims.find((candidate) => isClaimOfHostScopedDevice(identity, candidate));
  // A claim owned by a session of this daemon that the request may not see is listed without its
  // owner: the label would be another client's session handle (#4923). `open` still refuses the
  // device, and `device status` stays the host-level view of who holds a device.
  if (!claim || !claimOwnerVisible(req, sessionStore, claim)) return {};
  return { claimedBy: { session: claim.session, workspace: claim.workspace } };
}

async function resolveInventoryDevices(
  req: DaemonRequest,
  env: HostEnvironment['env'],
): Promise<DeviceInfo[]> {
  const requestedPlatform = req.flags?.platform;
  const devices = await listDeviceInventory(inventoryDeviceQuery(req, requestedPlatform, env));
  return filterInventoryDevices(devices, req.flags?.platform, req.flags?.target);
}

function inventoryDeviceQuery(
  req: DaemonRequest,
  platform: PlatformSelector | undefined,
  env: HostEnvironment['env'],
) {
  const flags = req.flags;
  // A provider runtime's connection lists only what its lease serves; without this scope the provider
  // declines and the inventory falls back to this host's devices. A logical lease such as `proxy`
  // lists the devices of the host behind it, so it keeps the unscoped query.
  const scope = resolveLeaseScope(req);
  const leaseProvider = leaseProviderRequiringRuntime(scope);
  return {
    leaseProvider,
    leaseId: leaseProvider ? scope.leaseId : undefined,
    platform,
    target: flags?.target,
    deviceName: flags?.device,
    udid: flags?.udid,
    serial: flags?.serial,
    iosSimulatorSetPath: inventoryIosSimulatorSetPath(
      flags?.iosSimulatorDeviceSet,
      platform,
      flags?.target,
      env,
    ),
    androidSerialAllowlist: resolveSortedAndroidSerialAllowlist(flags ?? {}, env),
    ...(allowsHostDevice(req) ? { includeAppSimulators: true as const } : {}),
  };
}

function inventoryIosSimulatorSetPath(
  configuredPath: string | undefined,
  platform: PlatformSelector | undefined,
  target: DeviceInfo['target'],
  env: HostEnvironment['env'],
) {
  return resolveRequestAppleSimulatorSetPath({
    requestedSetPath: configuredPath,
    platform,
    target,
    env,
  });
}

function filterInventoryDevices(
  devices: DeviceInfo[],
  platform: PlatformSelector | undefined,
  target: DeviceInfo['target'],
): DeviceInfo[] {
  const platformFiltered = platform
    ? devices.filter((device) => matchesRequestedPlatform(device, platform))
    : devices;
  return target
    ? platformFiltered.filter((device) => (device.target ?? 'mobile') === target)
    : platformFiltered;
}

async function capabilitiesInventoryResponse(params: {
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  resolveSessionRef?: ResolveRequestSessionRef;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
}): Promise<DaemonResponse> {
  const resolution = await resolveInventoryCommandDevice(params);
  if ('response' in resolution) return resolution.response;
  const { device, session } = resolution;
  const sessionOwnedAppStateAvailable = isSessionOwnedAppStateAvailable(
    device,
    session,
    params.req.flags,
  );
  const facts = await inspectCapabilityFacts(device, params.inspectFacts);
  return {
    ok: true,
    data: {
      device: publicDeviceInfo(device),
      ...(device.platform === 'android' && commandIsAvailableFromFacts('press', facts)
        ? { targetReadiness: { press: 'bounded-geometry' } }
        : {}),
      // `clipboard` lists under one command name, but its two halves ride independent routes on
      // Android (#2685): the write needs the build's `cmd clipboard` shell command and the read
      // needs the test IME active. A shell-capable device opened without the IME therefore still
      // lists `clipboard`, and a caller needs these keys to tell a write-only target from a
      // readable one. Projected from the same facts admission reads, one fact per leg.
      ...(commandIsAvailableFromFacts('clipboard', facts)
        ? {
            clipboardActions: clipboardActionsFromFacts(facts),
          }
        : {}),
      availableCommands: listRuntimeFactCommands().filter((command) => {
        // A session that already owns an app identity answers appstate itself, so it stays
        // available even when the sessionless runtime probe cannot see a foreground app. The
        // exception is an owner with no live session, whose refusal appstate reports.
        if (
          command === 'appstate' &&
          sessionOwnedAppStateAvailable &&
          !ownerRefusesSessionAppState(facts)
        ) {
          return true;
        }
        return commandIsAvailableFromFacts(command, facts);
      }),
    },
  };
}

/**
 * Which `clipboard` halves this device admits, read from the same facts admission reads: the
 * command stays in `availableCommands` when either leg is admitted, and these keys name the legs
 * so a caller never has to guess which one a listed `clipboard` can run.
 */
function clipboardActionsFromFacts(facts: RuntimeFacts<PlatformRuntimeOperations> | undefined): {
  read: boolean;
  write: boolean;
} {
  const admitted = (operation: RuntimeOperationKey<PlatformRuntimeOperations>) =>
    facts?.operations[operation]?.available === true;
  return { read: admitted('readClipboard'), write: admitted('writeClipboard') };
}

function ownerRefusesSessionAppState(
  facts: RuntimeFacts<PlatformRuntimeOperations> | undefined,
): boolean {
  if (!facts) return true;
  const required: readonly RuntimeOperationKey<PlatformRuntimeOperations>[] = appStateUse.required;
  const unavailable = required
    .map((operation) => facts.operations[operation])
    .find((fact) => !fact.available);
  return unavailable?.available === false && ownerHoldsNoLiveSession(unavailable.reason);
}

function isSessionOwnedAppStateAvailable(
  device: DeviceInfo,
  session: ReturnType<SessionStore['get']>,
  flags: DaemonRequest['flags'],
): boolean {
  if (!session) return false;
  if (!isIosFamily(device) && !isMacOs(device)) return false;
  if (!selectorTargetsSessionDevice(flags, session)) return false;
  return hasSessionAppIdentity(session) || hasMacSessionSurface(device, session);
}

function hasSessionAppIdentity(session: NonNullable<ReturnType<SessionStore['get']>>): boolean {
  return Boolean(session.appName || session.appBundleId);
}

function hasMacSessionSurface(
  device: DeviceInfo,
  session: NonNullable<ReturnType<SessionStore['get']>>,
): boolean {
  return Boolean(
    isMacOs(device) &&
    session.surface !== undefined &&
    session.surface !== 'app' &&
    session.surface !== 'frontmost-app',
  );
}

async function handleAppsInventory(params: {
  env: HostEnvironment['env'];
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  resolveSessionRef?: ResolveRequestSessionRef;
  bindDevice?: BindDeviceRuntime;
  platformServices: DaemonPlatformServices;
  providerAppCatalog?: ProviderAppCatalog;
  inspectFacts?: InspectDeviceRuntimeFacts;
  deviceShutdownDenied?: boolean;
}): Promise<DaemonResponse> {
  const { req, bindDevice, inspectFacts, platformServices } = params;
  const providerCatalogResponse = await resolveProviderAppCatalogResponse(
    req,
    params.providerAppCatalog,
  );
  if (providerCatalogResponse) return providerCatalogResponse;
  const resolution = await resolveInventoryCommandDevice(params);
  if ('response' in resolution) return resolution.response;
  const { device } = resolution;
  const appsFilter = assertResolvedAppsFilter(req.flags?.appsFilter);

  const runtimeResolution = await resolveAppsRuntime({
    device,
    inspectFacts,
    bindDevice,
    platformServices,
  });
  if ('response' in runtimeResolution) return runtimeResolution.response;
  const runtime = runtimeResolution.runtime;
  const readyDevice = await ensureAppsRuntimeReady(
    runtime,
    resolveDeviceReadinessInput({
      flags: req.flags ?? {},
      env: params.env,
      // #4993: an apps listing that boots a stopped emulator settles a failed boot's launch
      // through the one stop that proves no other session or claim owns it before it signals.
      stopUnownedAndroidEmulatorLaunch: composeAndroidEmulatorLaunchStop({
        sessionStore: params.sessionStore,
        sessionName: params.sessionName,
        workspace: requestCwd(req, params.sessionStore.host),
        deviceShutdownDenied: params.deviceShutdownDenied === true,
        launchedProcess: params.platformServices.launchedDeviceProcess,
      }),
    }),
  );
  const apps = await listAppsFromRuntime(runtime, readyDevice, appsFilter);
  return appsInventoryResponse(apps);
}

async function resolveProviderAppCatalogResponse(
  req: DaemonRequest,
  providerAppCatalog: ProviderAppCatalog | undefined,
): Promise<DaemonResponse | undefined> {
  const query = resolveProviderAppCatalogQuery(req);
  if (!providerAppCatalog || !query || !providerAppCatalog.supports(query.provider))
    return undefined;
  const apps = await providerAppCatalog.list(query, getRequestSignal(req.meta?.requestId));
  return { ok: true, data: { apps: [...apps] } };
}

function resolveProviderAppCatalogQuery(req: DaemonRequest): ProviderAppCatalogQuery | undefined {
  const leaseScope = resolveLeaseScope(req);
  if (leaseScope.leaseId) return undefined;
  const provider = leaseScope.leaseProvider;
  if (!provider) return undefined;
  const platform = req.flags?.platform;
  if (platform !== 'android' && platform !== 'ios') return undefined;
  return {
    provider,
    platform,
    ...(req.internal?.publicNetworkOnly ? { publicNetworkOnly: true } : {}),
  };
}

async function inspectCapabilityFacts(
  device: DeviceInfo,
  inspectFacts: InspectDeviceRuntimeFacts | undefined,
): Promise<RuntimeFacts<PlatformRuntimeOperations> | undefined> {
  if (!inspectFacts) return undefined;
  try {
    return await inspectFacts(device, RUNTIME_OPERATION_NAMES);
  } catch (error) {
    // A device the request may not use is a refusal, not a device with no capabilities.
    if (isDeviceAdmissionRefusal(error)) throw error;
    // Capability projection is advisory. A provider facts failure must fail closed rather than
    // reconstructing support from the retired capability matrix.
    return undefined;
  }
}

async function resolveAppsRuntime(params: {
  device: DeviceInfo;
  inspectFacts: InspectDeviceRuntimeFacts | undefined;
  platformServices: DaemonPlatformServices;
  bindDevice: BindDeviceRuntime | undefined;
}): Promise<{ response: DaemonResponse } | { runtime: BoundDeviceRuntime<typeof appsRuntimeUse> }> {
  const facts = await requireRuntimeFacts(params.inspectFacts)(params.device);
  const unavailable = [facts.operations.ensureReady, facts.operations.listApps].find(
    (fact) => !fact.available,
  );
  if (unavailable && !unavailable.available) {
    return { response: unsupportedOperationResponse('apps', unavailable) };
  }
  return { runtime: await requireRuntimeBinding(params.bindDevice)(params.device, appsRuntimeUse) };
}

function appsInventoryResponse(apps: readonly { id: string; name: string }[]): DaemonResponse {
  return {
    ok: true,
    data: {
      apps: apps.map((app) =>
        app.name && app.name !== app.id ? `${app.name} (${app.id})` : app.id,
      ),
    },
  };
}

async function resolveInventoryCommandDevice(params: {
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  resolveSessionRef?: ResolveRequestSessionRef;
  platformServices: DaemonPlatformServices;
}): Promise<
  { device: DeviceInfo; session: ReturnType<SessionStore['get']> } | { response: DaemonResponse }
> {
  const {
    req,
    sessionName,
    sessionStore,
    platformServices,
    resolveSessionRef = resolveRequestSessionRef,
  } = params;
  // The one lease-checked session read of `apps` and `capabilities`. A leased session can open
  // here after the admission of a command that holds no session lock.
  const session = resolveSessionRef(req, sessionStore.lookup(sessionName))?.session;
  const flags = req.flags ?? {};
  const response = requireSessionOrExplicitSelector(req.command, session, flags);
  if (response) return { response };

  return {
    session,
    device: await resolveCommandDevice({
      session,
      req,
      env: sessionStore.host.env,
      platformServices,
      androidAvdSelection: resolveCommandAndroidAvdSelection(req.command),
    }),
  };
}

function publicDeviceInfo({
  simulatorSetPath: _simulatorSetPath,
  iosPhysicalDeviceBackend: _iosPhysicalDeviceBackend,
  appleOs,
  ...device
}: DeviceInfo): Record<string, unknown> {
  return {
    ...device,
    platform: publicPlatformString({ platform: device.platform, appleOs }),
    ...(isApplePlatform(device.platform) && appleOs ? { appleOs } : {}),
  };
}

/**
 * The presentation-only device description `session list` reports beside the session's identity:
 * the hardware model and OS version the host's discovery read. Omitted when discovery reported
 * neither, so a caller never reads a guessed OS for a session.
 */
function publicDeviceDescription(device: DeviceInfo): Record<string, unknown> {
  return {
    ...(device.model ? { model: device.model } : {}),
    ...(device.osVersion ? { osVersion: device.osVersion } : {}),
  };
}

function matchesRequestedPlatform(
  device: DeviceInfo,
  requestedPlatform: PlatformSelector | undefined,
): boolean {
  return matchesPlatformSelector(device, requestedPlatform);
}
