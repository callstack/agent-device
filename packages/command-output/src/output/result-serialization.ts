import type {
  AgentDeviceDevice,
  AgentDeviceSession,
  AgentDeviceSessionDevice,
  AppCloseResult,
  AppDeployResult,
  AppInstallFromSourceResult,
  AppOpenResult,
  CaptureSnapshotResult,
  SessionCloseResult,
} from '@agent-device/contracts/client';
import type { CloudArtifactsResult } from '@agent-device/contracts/observability';
import type { ScriptDeliveryFailure } from '@agent-device/kernel/contracts';
import { publicSnapshotCaptureAnnotations } from '@agent-device/contracts/capture';
import { isSerialAddressablePlatform } from '@agent-device/kernel/device';
import { successText, withSuccessText } from '@agent-device/kernel/success-text';
import {
  resolveDeployResultTarget,
  resolveInstallFromSourceResultTarget,
} from '@agent-device/contracts/deploy-result-target';

function serializeSessionDevice(
  device: AgentDeviceSessionDevice,
  options: { includeSerial?: boolean } = {},
): Record<string, unknown> {
  const includeSerial = options.includeSerial ?? true;
  const serial = sessionDeviceSerial(device);
  return {
    platform: device.platform,
    target: device.target,
    device: device.name,
    id: device.id,
    ...(device.kind ? { kind: device.kind } : {}),
    ...(device.model ? { model: device.model } : {}),
    ...(device.osVersion ? { osVersion: device.osVersion } : {}),
    ...(device.platform === 'ios'
      ? {
          device_udid: device.ios?.udid ?? device.id,
          ios_simulator_device_set: device.ios?.simulatorSetPath ?? null,
        }
      : {}),
    ...(includeSerial && serial ? { serial } : {}),
  };
}

function sessionDeviceSerial(device: AgentDeviceSessionDevice): string | undefined {
  return isSerialAddressablePlatform(device.platform)
    ? (device.identifiers.serial ?? device.id)
    : undefined;
}

export function serializeSessionListEntry(session: AgentDeviceSession): Record<string, unknown> {
  return {
    name: session.name,
    ...(session.address ? { address: session.address } : {}),
    ...(session.sessionStateDir ? { sessionStateDir: session.sessionStateDir } : {}),
    ...(session.runnerLogPath ? { runnerLogPath: session.runnerLogPath } : {}),
    ...serializeSessionDevice(session.device, { includeSerial: false }),
    createdAt: session.createdAt,
  };
}

export function serializeDevice(device: AgentDeviceDevice): Record<string, unknown> {
  return {
    platform: device.platform,
    ...(device.appleOs ? { appleOs: device.appleOs } : {}),
    id: device.id,
    name: device.name,
    kind: device.kind,
    target: device.target,
    ...(device.model ? { model: device.model } : {}),
    ...(device.osVersion ? { osVersion: device.osVersion } : {}),
    ...(typeof device.booted === 'boolean' ? { booted: device.booted } : {}),
    ...(device.claimedBy ? { claimedBy: device.claimedBy } : {}),
  };
}

export function serializeSnapshotResult(result: CaptureSnapshotResult): Record<string, unknown> {
  return {
    nodes: result.nodes,
    ...(result.truncated === undefined ? {} : { truncated: result.truncated }),
    ...(result.appName ? { appName: result.appName } : {}),
    ...(result.appBundleId ? { appBundleId: result.appBundleId } : {}),
    ...(result.attachedAppBundleId ? { attachedAppBundleId: result.attachedAppBundleId } : {}),
    ...(result.visibility ? { visibility: result.visibility } : {}),
    ...serializeKeyboardFacts(result),
    ...(result.viewport ? { viewport: result.viewport } : {}),
    ...(result.presentedSurface ? { presentedSurface: result.presentedSurface } : {}),
    ...(result.postGestureOutcome ? { postGestureOutcome: result.postGestureOutcome } : {}),
    ...publicSnapshotCaptureAnnotations({
      ...result,
      ...(result.snapshotQuality ? { quality: result.snapshotQuality } : {}),
      ...(result.snapshotQualityNotes ? { qualityNotes: result.snapshotQualityNotes } : {}),
    }),
    ...(result.unchanged ? { unchanged: result.unchanged } : {}),
    ...(result.snapshotDiagnostics ? { snapshotDiagnostics: result.snapshotDiagnostics } : {}),
    // ADR 0016 (#4564): a remote recording's script this capture recorded did not reach the caller
    // file. The capture still succeeded, so this is the only channel that says the file is stale.
    ...serializeScriptDeliveryDisclosure(result),
    ...(result.fallbackScreenshotPath
      ? { fallbackScreenshotPath: result.fallbackScreenshotPath }
      : {}),
    // ADR 0014: a ref-issuing snapshot retains its response-level generation so
    // JSON callers can pair a plain `@e12` with `-s<refsGeneration>` before a mutation.
    ...(result.refsGeneration !== undefined ? { refsGeneration: result.refsGeneration } : {}),
  };
}

function serializeKeyboardFacts(result: CaptureSnapshotResult): Record<string, unknown> {
  return {
    ...(result.keyboard ? { keyboard: result.keyboard } : {}),
    ...(result.keyboardEnterServed ? { keyboardEnterServed: true } : {}),
    ...(result.keyboardDismissServed ? { keyboardDismissServed: true } : {}),
  };
}

export function serializeDeployResult(result: AppDeployResult): Record<string, unknown> {
  return withSuccessText(
    {
      app: result.app,
      appPath: result.appPath,
      platform: result.platform,
      ...(result.appId ? { appId: result.appId } : {}),
      ...(result.bundleId ? { bundleId: result.bundleId } : {}),
      ...(result.package ? { package: result.package } : {}),
    },
    `Installed: ${resolveDeployResultTarget(result)}`,
  );
}

export function serializeInstallFromSourceResult(
  result: AppInstallFromSourceResult,
): Record<string, unknown> {
  return withSuccessText(
    {
      launchTarget: result.launchTarget,
      ...(result.appName ? { appName: result.appName } : {}),
      ...(result.appId ? { appId: result.appId } : {}),
      ...(result.bundleId ? { bundleId: result.bundleId } : {}),
      ...(result.packageName ? { package: result.packageName } : {}),
      ...(result.installablePath ? { installablePath: result.installablePath } : {}),
      ...(result.archivePath ? { archivePath: result.archivePath } : {}),
      ...(result.materializationId ? { materializationId: result.materializationId } : {}),
      ...(result.materializationExpiresAt
        ? { materializationExpiresAt: result.materializationExpiresAt }
        : {}),
    },
    `Installed: ${resolveInstallFromSourceResultTarget(result)}`,
  );
}

function serializeOpenMetro({ metroForwardedPort, metroPreferencesNotWritten }: AppOpenResult) {
  return {
    ...(metroForwardedPort ? { metroForwardedPort } : {}),
    ...(metroPreferencesNotWritten ? { metroPreferencesNotWritten } : {}),
  };
}

export function serializeOpenResult(result: AppOpenResult): Record<string, unknown> {
  const target = result.appName ?? result.appBundleId ?? result.session;
  return withSuccessText(
    {
      session: result.session,
      ...serializeScriptDeliveryDisclosure(result),
      ...serializeOpenSessionPaths(result),
      ...serializeOpenMetro(result),
      ...(result.appName ? { appName: result.appName } : {}),
      ...(result.appBundleId ? { appBundleId: result.appBundleId } : {}),
      ...(result.otherLauncherActivities
        ? { otherLauncherActivities: result.otherLauncherActivities }
        : {}),
      ...(result.selection ? { selection: result.selection } : {}),
      ...(result.startup ? { startup: result.startup } : {}),
      ...(result.runtime ? { runtime: result.runtime } : {}),
      ...(result.device ? serializeSessionDevice(result.device) : {}),
      ...(result.launchConfirmation ? { launchConfirmation: result.launchConfirmation } : {}),
      ...(result.launchConfirmation === 'unanswered' && result.launchConfirmationReason
        ? { launchConfirmationReason: result.launchConfirmationReason }
        : {}),
      ...(result.launchConfirmationProbeFailure
        ? { launchConfirmationProbeFailure: result.launchConfirmationProbeFailure }
        : {}),
      ...(result.snapshot ? { snapshot: result.snapshot } : {}),
      ...(result.initialSnapshotError ? { initialSnapshotError: result.initialSnapshotError } : {}),
    },
    target ? `Opened: ${target}` : 'Opened',
  );
}

function serializeOpenSessionPaths(result: AppOpenResult): Record<string, string> {
  return {
    ...(result.sessionStateDir ? { sessionStateDir: result.sessionStateDir } : {}),
    ...(result.runnerLogPath ? { runnerLogPath: result.runnerLogPath } : {}),
    ...(result.requestLogPath ? { requestLogPath: result.requestLogPath } : {}),
    ...(result.eventLogPath ? { eventLogPath: result.eventLogPath } : {}),
  };
}

/**
 * ADR 0016 (#4564): a remote recording's script version that did not reach the caller file, beside
 * the warning that says so. The action kept its success, so machine output has to name the stale
 * file rather than leave a caller assuming the file was written.
 */
function serializeScriptDeliveryDisclosure(result: {
  warnings?: string[];
  scriptDeliveryFailure?: ScriptDeliveryFailure;
}): Record<string, unknown> {
  return {
    ...(result.warnings?.length ? { warnings: result.warnings } : {}),
    ...(result.scriptDeliveryFailure
      ? { scriptDeliveryFailure: result.scriptDeliveryFailure }
      : {}),
  };
}

export function serializeCloseResult(
  result: SessionCloseResult | AppCloseResult,
): Record<string, unknown> {
  return {
    session: result.session,
    ...(result.shutdown ? { shutdown: result.shutdown } : {}),
    ...('provider' in result && result.provider ? { provider: result.provider } : {}),
    ...serializeScriptDeliveryDisclosure(result),
    ...successText(
      [
        result.session ? `Closed: ${result.session}` : 'Closed',
        ...formatDeliveredArtifactLines(
          'provider' in result ? result.provider?.cloudArtifacts : undefined,
        ),
      ].join('\n'),
    ),
  };
}

/**
 * The ready provider artifacts a released session left behind, and the provider's note on them. A remote
 * client cannot open a path on the daemon host, so the daemon artifact id is printed beside it.
 */
export function formatDeliveredArtifactLines(
  cloudArtifacts: CloudArtifactsResult | undefined,
): string[] {
  return [
    ...(cloudArtifacts?.cloudArtifacts ?? [])
      .filter((artifact) => (artifact.availability ?? 'ready') === 'ready' && artifact.url)
      .slice(0, 3)
      .map(
        ({ name, url, artifactId }) => `${name}: ${url}${artifactId ? ` id=${artifactId}` : ''}`,
      ),
    ...(cloudArtifacts?.message ? [cloudArtifacts.message] : []),
  ];
}
