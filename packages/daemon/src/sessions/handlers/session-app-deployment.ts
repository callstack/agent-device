import { resolveCommandAndroidAvdSelection } from '../../core/daemon-command-registry.ts';
import { bootStoppedLocalAndroidDevice } from '../../core/stopped-local-android-device.ts';
import { composeAndroidEmulatorLaunchStop } from '../android-emulator-launch-stop.ts';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonPlatformServices } from '../../core/platform-services.ts';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import { getRequestDeadlineMs, getRequestSignal } from '@agent-device/host-kit/request';
import { expandSessionPath } from '@agent-device/host-kit/session-paths';
import fs from 'node:fs';
import path from 'node:path';
import type { AppDeploymentResult } from '@agent-device/contracts/app-deployment-runtime';
import type { AppUninstallResponse } from '@agent-device/contracts/client';
import type { DeviceReadinessRuntimeOperations } from '@agent-device/contracts/device-readiness-runtime';
import {
  deployAppUse,
  pullAppGroupFileUse,
  readySendPushNotificationUse,
  uninstallAppUse,
} from '@agent-device/contracts/app-deployment-runtime-plan';
import { canonicalDeviceId, isIosFamily, publicPlatformString } from '@agent-device/kernel/device';
import {
  normalizeError,
  sessionOrDeviceSelectorRequiredDetails,
} from '@agent-device/kernel/errors';
import { allowsHostDevice } from '../../core/daemon-policy.ts';
import { hasExplicitDeviceSelector } from '../../core/device/device-selector-intent.ts';
import { parseInlineNotificationPayload, readNotificationPayload } from '../dispatch-payload.ts';
import {
  cleanupUploadedArtifact,
  prepareUploadedArtifact,
  requestArtifactOwner,
  reserveFileOutput,
} from '../../resources/artifact-tracking.ts';
import { expireRefFrame } from '../../core/ref-frame.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../core/request-runtime-binding.ts';
import type { SessionStore } from '../../core/session-store.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import { requestCwd } from '../../core/context.ts';
import type { SessionRef, SessionState } from '../../core/session-state.ts';
import { resolveDeployResultTarget } from '@agent-device/contracts/deploy-result-target';
import { withSuccessText } from '@agent-device/kernel/success-text';
import { recordSessionAction } from '../../core/session-action-recorder.ts';
import {
  requireSessionOrExplicitSelector,
  resolveCommandDevice,
  selectorTargetsSessionDevice,
} from '../../resources/session-device-resolution.ts';
import {
  requireRuntimeBinding,
  requireRuntimeFacts,
  type RuntimeCommandHandlerParams,
  unavailableRuntimeOperationResponse,
} from '../../core/session-runtime-admission.ts';
import { errorResponse } from '@agent-device/kernel/contracts';

type DeployCommand = 'install' | 'reinstall';

type DeployResult = Readonly<{
  app: string;
  appPath: string;
  appName?: string;
  appId?: string;
  bundleId?: string;
  package?: string;
  packageName?: string;
  launchTarget?: string;
  platform: 'ios' | 'android' | 'harmonyos';
}>;

export async function handleAppDeploymentCommand(params: {
  host: HostEnvironment;
  req: DaemonRequest;
  command: DeployCommand;
  sessionName: string;
  sessionStore: SessionStore;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
  deviceShutdownDenied?: boolean;
}): Promise<DaemonResponse> {
  const { req, command, sessionName, sessionStore } = params;
  const ref = sessionStore.lookup(sessionName);
  const session = ref?.session;
  const flags = req.flags ?? {};
  const guard = requireSessionOrExplicitSelector(command, session, flags);
  if (guard) return guard;
  const target = resolveDeployTarget(command, req.positionals ?? []);
  if (!target.ok) return target.response;

  const uploadedArtifactId = req.meta?.uploadedArtifactId;
  // Acquire before the cleanup scope: a rejected foreign upload ID must not delete that upload.
  const appPath = uploadedArtifactId
    ? prepareUploadedArtifact(uploadedArtifactId, req.meta?.tenantId)
    : expandSessionPath(target.appPathInput, requestCwd(req, params.host));
  try {
    if (!fs.existsSync(appPath)) {
      return errorResponse('INVALID_ARGS', `App binary not found: ${appPath}`);
    }

    let device = await resolveCommandDevice({
      session,
      req,
      env: sessionStore.host.env,
      androidAvdSelection: resolveCommandAndroidAvdSelection(command),
      platformServices: params.platformServices,
    });
    const facts = await requireRuntimeFacts(params.inspectFacts)(device);
    const unsupported = unavailableRuntimeOperationResponse(command, facts.operations.deployApp);
    if (unsupported) return unsupported;

    const bindDevice = requireRuntimeBinding(params.bindDevice);
    let runtime = await bindDevice(device, deployAppUse);
    const booted = await bootStoppedLocalAndroidDevice({
      device,
      owner: runtime.owner,
      bindDevice,
      flags,
      env: sessionStore.host.env,
      deadlineAtMs: undefined,
      stopUnownedAndroidEmulatorLaunch: composeAndroidEmulatorLaunchStop({
        sessionStore,
        sessionName,
        workspace: requestCwd(req, params.host),
        command: req.command,
        callerCwd: req.meta?.cwd,
        deviceShutdownDenied: params.deviceShutdownDenied === true,
      }),
    });
    if (booted) {
      device = booted;
      runtime = await bindDevice(device, deployAppUse);
    }
    // ADR 0014: deployment can replace the visible surface. Do this immediately before the
    // bound operation so an admission failure never discards a still-valid reference frame.
    expireRefsBeforeDispatch(sessionStore, ref);
    const identify = prepareInstallIdentity(device, appPath, target.app, params);
    const deployment = await runtime.operations.deployApp({
      app: target.app,
      appPath,
      replaceExisting: command === 'reinstall',
    });
    const result = buildDeployResult(device, target.app, appPath, await identify(deployment));
    const data = withSuccessText(
      result,
      `Installed: ${result.appName ?? resolveDeployResultTarget(result)}`,
    );
    updateHarmonyDeploymentSession(sessionStore, ref, result);
    recordSessionAction(sessionStore, ref, req, command, data);
    return { ok: true, data };
  } finally {
    if (uploadedArtifactId) cleanupUploadedArtifact(uploadedArtifactId);
  }
}

function expireRefsBeforeDispatch(sessionStore: SessionStore, ref: SessionRef | undefined): void {
  if (ref) expireRefFrame(sessionStore.requireCurrent(ref));
}

export async function readyDeviceForDispatch(
  params: RuntimeCommandHandlerParams,
  ref: SessionRef | undefined,
  ensureReady: DeviceReadinessRuntimeOperations['ensureReady'],
): Promise<void> {
  const { req, sessionName, sessionStore } = params;
  await ensureReady({
    stopUnownedAndroidEmulatorLaunch: composeAndroidEmulatorLaunchStop({
      sessionStore,
      sessionName,
      workspace: requestCwd(req, params.host),
      command: req.command,
      callerCwd: req.meta?.cwd,
      deviceShutdownDenied: params.deviceShutdownDenied === true,
    }),
  });
  // ADR 0014: a dispatch may change the visible surface. Keep an admission failure
  // non-destructive, but expire immediately before dispatch so an attempted provider operation
  // that fails after crossing the side-effect seam cannot leave stale refs authorized.
  expireRefsBeforeDispatch(sessionStore, ref);
}

export async function handlePushNotificationCommand(
  params: RuntimeCommandHandlerParams,
  ref?: SessionRef,
): Promise<DaemonResponse> {
  const { req, sessionStore } = params;
  const session = ref?.session;
  const flags = req.flags ?? {};
  const guard = requireSessionOrExplicitSelector('push', session, flags);
  if (guard) return guard;

  const appId = req.positionals?.[0]?.trim();
  const payloadArg = req.positionals?.[1]?.trim();
  if (!appId || !payloadArg) {
    return errorResponse(
      'INVALID_ARGS',
      'push requires <bundle|package> <payload.json|inline-json>',
    );
  }
  const payload = req.internal?.publicNetworkOnly
    ? parseInlineNotificationPayload(payloadArg)
    : await readNotificationPayload(payloadArg, {
        resolvePath: (value) => expandSessionPath(value, requestCwd(req, params.host)),
      });
  const device = await resolveCommandDevice({
    session,
    req,
    env: sessionStore.host.env,
    platformServices: params.platformServices,
  });
  const facts = await requireRuntimeFacts(params.inspectFacts)(device);
  const unsupported =
    unavailableRuntimeOperationResponse('push', facts.operations.ensureReady) ??
    unavailableRuntimeOperationResponse('push', facts.operations.sendPushNotification);
  if (unsupported) return unsupported;

  const runtime = await requireRuntimeBinding(params.bindDevice)(
    device,
    readySendPushNotificationUse,
  );
  await readyDeviceForDispatch(params, ref, runtime.operations.ensureReady);
  const result = await runtime.operations.sendPushNotification({ appId, payload });
  const data = isIosFamily(device)
    ? withSuccessText({ platform: 'ios', bundleId: appId }, `Pushed notification to ${appId}`)
    : withSuccessText(
        {
          platform: publicPlatformString(device),
          package: appId,
          action: result.action,
          extrasCount: result.extrasCount,
        },
        `Pushed notification to ${appId}`,
      );
  recordSessionAction(sessionStore, ref, req, 'push', data, {
    positionals: [appId, payloadArg],
  });
  return { ok: true, data };
}

export async function handlePullCommand(
  params: RuntimeCommandHandlerParams,
  ref?: SessionRef,
): Promise<DaemonResponse> {
  const { req, sessionStore } = params;
  const session = ref?.session;
  const flags = req.flags ?? {};
  const remotePull = isRemotePullRequest(req);
  const guard = guardPullRequest(remotePull, session, flags);
  if (guard) return guard;
  const input = parsePullCommandInput(req, session, flags);
  if (!input.ok) return input.response;

  const device = await resolveCommandDevice({
    session,
    req,
    env: sessionStore.host.env,
    platformServices: params.platformServices,
  });
  if (
    remotePull &&
    session &&
    canonicalDeviceId(device.id) !== canonicalDeviceId(session.device.id)
  ) {
    return errorResponse(
      'INVALID_ARGS',
      'pull on a remote daemon must bind to the device held by the active session.',
    );
  }
  const facts = await requireRuntimeFacts(params.inspectFacts)(device);
  const unsupported = unavailableRuntimeOperationResponse(
    'pull',
    facts.operations.pullAppGroupFile,
  );
  if (unsupported) return unsupported;

  const runtime = await requireRuntimeBinding(params.bindDevice)(device, pullAppGroupFileUse);
  const fileName = path.basename(input.remotePath) || 'pulled-file';
  const reserved = input.remoteOutput
    ? reserveFileOutput('app-group-file', fileName, {
        lifetimeId: ref?.lifetime.journalId ?? req.meta?.requestId ?? 'pull',
        ...requestArtifactOwner(req),
      })
    : undefined;
  const outPath =
    reserved?.path ?? expandSessionPath(input.rawOutPath!, requestCwd(req, params.host));
  try {
    await runtime.operations.pullAppGroupFile({
      appGroup: input.appGroup,
      remotePath: input.remotePath,
      outPath,
      appBundleId: input.appBundleId,
    });
    const artifact = reserved?.commit({
      field: 'localPath',
      fileName,
      localPath: input.clientPath,
    });
    return {
      ok: true,
      data: buildPullResponseData(device, input, artifact?.localPath ?? outPath, artifact),
    };
  } catch (error) {
    reserved?.discard();
    throw error;
  }
}

function buildPullResponseData(
  device: SessionState['device'],
  input: Extract<ReturnType<typeof parsePullCommandInput>, { ok: true }>,
  localPath: string,
  artifact: ReturnType<ReturnType<typeof reserveFileOutput>['commit']> | undefined,
) {
  const kind = device.kind === 'simulator' ? 'simulator' : 'device';
  const data = {
    platform: 'ios',
    deviceId: device.id,
    deviceName: device.name,
    kind,
    appGroup: input.appGroup,
    ...(input.appBundleId ? { appBundleId: input.appBundleId } : {}),
    remotePath: input.remotePath,
    localPath,
    ...(artifact ? { artifacts: [artifact] } : {}),
  };
  return withSuccessText(
    data,
    `Pulled ${input.appGroup}:${input.remotePath} from ${device.name} (${device.id}) to ${localPath}`,
  );
}

function isRemotePullRequest(req: DaemonRequest): boolean {
  return !allowsHostDevice(req) || Boolean(req.meta?.clientArtifactPaths?.localPath);
}

function guardPullRequest(
  remotePull: boolean,
  session: SessionState | undefined,
  flags: NonNullable<DaemonRequest['flags']>,
): DaemonResponse | null {
  if (!remotePull) return requireSessionOrExplicitSelector('pull', session, flags);
  if (!session) {
    return errorResponse(
      'INVALID_ARGS',
      'pull on a remote daemon requires an active session holding the target device.',
      sessionOrDeviceSelectorRequiredDetails(),
    );
  }
  if (hasExplicitDeviceSelector(flags) && !selectorTargetsSessionDevice(flags, session)) {
    return errorResponse(
      'INVALID_ARGS',
      'pull on a remote daemon cannot target a device outside the active session.',
    );
  }
  return null;
}

function parsePullCommandInput(
  req: DaemonRequest,
  session: SessionState | undefined,
  flags: NonNullable<DaemonRequest['flags']>,
) {
  const remotePath = req.positionals?.[0]?.trim();
  const positionalOutPath = req.positionals?.[1];
  const hasOutPath = Boolean(positionalOutPath?.trim());
  const appGroup = flags.appGroup?.trim();
  const clientPath = req.meta?.clientArtifactPaths?.localPath;
  const remoteOutput = Boolean(req.internal?.publicNetworkOnly || clientPath);
  if (!remotePath || (!remoteOutput && !hasOutPath) || !appGroup) {
    return {
      ok: false as const,
      response: errorResponse(
        'INVALID_ARGS',
        'pull requires <remote-path> <local-path> and --app-group <group-id>.',
      ),
    };
  }
  return {
    ok: true as const,
    remotePath,
    rawOutPath: hasOutPath ? positionalOutPath : undefined,
    appGroup,
    clientPath,
    remoteOutput,
    appBundleId: flags.targetApp?.trim() || session?.appBundleId,
  };
}

export async function handleUninstallCommand(
  params: RuntimeCommandHandlerParams,
): Promise<DaemonResponse> {
  const { req, sessionName, sessionStore } = params;
  const ref = sessionStore.lookup(sessionName);
  const session = ref?.session;
  const flags = req.flags ?? {};
  const guard = requireSessionOrExplicitSelector('uninstall', session, flags);
  if (guard) return guard;

  const app = req.positionals?.[0]?.trim();
  if (!app) return errorResponse('INVALID_ARGS', 'uninstall requires <app>');
  const device = await resolveCommandDevice({
    session,
    req,
    env: sessionStore.host.env,
    platformServices: params.platformServices,
  });
  const facts = await requireRuntimeFacts(params.inspectFacts)(device);
  const unsupported = unavailableRuntimeOperationResponse(
    'uninstall',
    facts.operations.uninstallApp,
  );
  if (unsupported) return unsupported;

  const runtime = await requireRuntimeBinding(params.bindDevice)(device, uninstallAppUse);
  expireRefsBeforeDispatch(sessionStore, ref);
  const result = await runtime.operations.uninstallApp({ app });
  const platform = isIosFamily(device) ? 'ios' : publicPlatformString(device);
  const appId = !result.wasInstalled
    ? undefined
    : 'bundleId' in result
      ? result.bundleId
      : result.packageName;
  const data: AppUninstallResponse = appId
    ? withSuccessText({ platform, app, wasInstalled: true, appId }, `Uninstalled: ${appId}`)
    : withSuccessText({ platform, app, wasInstalled: false }, `Not installed: ${app}`);
  recordSessionAction(sessionStore, ref, req, 'uninstall', data);
  return { ok: true, data };
}

function buildDeployResult(
  device: SessionState['device'],
  app: string,
  appPath: string,
  deployment: AppDeploymentResult,
): DeployResult {
  // This response normalization remains daemon-owned; platform runtimes own the mechanics.
  if (isIosFamily(device)) {
    return buildIosDeployResult(app, appPath, deployment);
  }
  return buildNonIosDeployResult(device, app, appPath, deployment);
}

function prepareInstallIdentity(
  device: SessionState['device'],
  appPath: string,
  hint: string,
  { platformServices, req }: { platformServices: DaemonPlatformServices; req: DaemonRequest },
) {
  const ios = isIosFamily(device);
  const source = ios ? installIdentitySource(appPath) : undefined;
  function sourceUnchanged() {
    const current = installIdentitySource(appPath);
    return source && current?.file === source.file && current.stamp === source.stamp;
  }
  return async (deployment: AppDeploymentResult) => {
    if (!ios || deployment.bundleId) return deployment;
    if (!source || !sourceUnchanged()) {
      reportIdentityFailure(source ? 'changed' : 'missing');
      return deployment;
    }
    const bundleId = await installedBundleId(
      platformServices,
      source.file,
      hint,
      req.meta?.requestId,
    );
    if (!bundleId) return deployment;
    if (sourceUnchanged()) return { ...deployment, bundleId };
    reportIdentityFailure('changed');
    return deployment;
  };
}

function installIdentitySource(appPath: string) {
  try {
    const file = path.join(fs.realpathSync.native(path.dirname(appPath)), path.basename(appPath));
    const stamp = installIdentityStamp(file);
    if (stamp) return { file, stamp };
  } catch {
    return undefined;
  }
}

function installIdentityStamp(appPath: string) {
  try {
    let stat = fs.statSync(appPath, { bigint: true });
    if (stat.isDirectory() && appPath.toLowerCase().endsWith('.app'))
      stat = fs.lstatSync(path.join(appPath, 'Info.plist'), { bigint: true });
    if (stat.isFile()) return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    // Metadata is optional. Deployment decides whether the path is usable.
  }
}

function reportIdentityFailure(reason: unknown) {
  emitDiagnostic({ level: 'warn', phase: 'install_bundle_id', data: { reason } });
}

async function installedBundleId(
  services: DaemonPlatformServices,
  appPath: string,
  hint: string,
  requestId?: string,
) {
  const deadline = getRequestDeadlineMs(requestId);
  // Leave time to return the successful deployment before the client times out.
  const budget = deadline === undefined ? 15_000 : Math.min(15_000, deadline - Date.now() - 250);
  if (budget <= 0) {
    reportIdentityFailure('timeout');
    return;
  }
  const controller = new AbortController();
  const request = getRequestSignal(requestId);
  const signal = request ? AbortSignal.any([controller.signal, request]) : controller.signal;
  try {
    const result = await settleWithin(
      () => services.readIosInstallBundleId(appPath, hint, signal),
      budget,
    );
    if (result.kind === 'settled' && result.value) return result.value;
    reportIdentityFailure(result.kind === 'deadline' ? 'timeout' : 'missing');
  } catch (error) {
    const { code, details } = normalizeError(error);
    reportIdentityFailure(details?.reason ?? code);
  } finally {
    controller.abort();
  }
}

function buildIosDeployResult(
  app: string,
  appPath: string,
  deployment: AppDeploymentResult,
): DeployResult {
  const bundleId = deployment.bundleId;
  return {
    app: app || bundleId || deployment.launchTarget || appPath,
    appPath,
    platform: 'ios',
    ...(bundleId ? { appId: bundleId, bundleId } : {}),
    appName: deployment.appName,
    launchTarget: deployment.launchTarget,
  };
}

function buildNonIosDeployResult(
  device: SessionState['device'],
  app: string,
  appPath: string,
  deployment: AppDeploymentResult,
): DeployResult {
  const packageName = deployment.packageName;
  const platform = device.platform === 'harmonyos' ? 'harmonyos' : 'android';
  return {
    app: app || packageName || deployment.launchTarget || appPath,
    appPath,
    platform,
    ...(packageName ? { appId: packageName, package: packageName, packageName } : {}),
    appName: deployment.appName,
    launchTarget: deployment.launchTarget,
  };
}

function updateHarmonyDeploymentSession(
  sessionStore: SessionStore,
  ref: SessionRef | undefined,
  result: DeployResult,
): void {
  if (!ref || result.platform !== 'harmonyos' || !result.appId) return;
  sessionStore.update(ref, {
    appBundleId: result.appId,
    appName: result.appName ?? result.app,
  });
}

function resolveDeployTarget(
  command: DeployCommand,
  positionals: string[],
):
  | Readonly<{ ok: true; app: string; appPathInput: string }>
  | Readonly<{ ok: false; response: DaemonResponse }> {
  const first = positionals[0]?.trim();
  const second = positionals[1]?.trim();
  if (command === 'install') {
    const appPathInput = second ?? first;
    if (!appPathInput) {
      return {
        ok: false,
        response: errorResponse('INVALID_ARGS', 'install requires: install <path-to-app-binary>'),
      };
    }
    return { ok: true, app: second ? (first ?? '') : '', appPathInput };
  }
  if (!first || !second) {
    return {
      ok: false,
      response: errorResponse(
        'INVALID_ARGS',
        'reinstall requires: reinstall <app> <path-to-app-binary>',
      ),
    };
  }
  return { ok: true, app: first, appPathInput: second };
}
