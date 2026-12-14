import { recoverAppLogResourcesAfterDaemonLock } from '@agent-device/capture-kit/app-log-resource-recovery';
import { createRecoveryPlatformScope } from '@agent-device/daemon-contracts/device-claim-recovery';
import type { ResourceDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { PlatformOwnerLifecycle } from '../../core/platform-owner-lifecycle.ts';
import type { AppLogAdmissionLedger } from '../../resources/app-log-admission-ledger.ts';

type AppLogStartupRecoveryInput = Readonly<{
  sessionsDir: string;
  ownerLifecycle: PlatformOwnerLifecycle;
  gateway: Parameters<typeof recoverAppLogResourcesAfterDaemonLock>[0]['gateway'];
  appLogAdmissionLedger: AppLogAdmissionLedger;
  startupDiagnostics: ResourceDiagnostic[];
}>;

/**
 * Startup, after the daemon lock: recovers the app-log sessions a prior daemon left behind. Legacy
 * markers it cannot recover stay in the admission ledger, and every outcome is a startup diagnostic.
 */
export async function recoverAppLogSessionsAtStartup(
  input: AppLogStartupRecoveryInput,
): Promise<void> {
  const { sessionsDir, startupDiagnostics } = input;
  const legacyMarkerRecovery = await input.ownerLifecycle.recoverLegacyAppLogMarkers(sessionsDir);
  input.appLogAdmissionLedger.retainLegacyMarkers(legacyMarkerRecovery.retained);
  for (const markerPath of legacyMarkerRecovery.recovered) {
    startupDiagnostics.push({
      phase: 'app_log_legacy_marker_recovered',
      resourcePath: markerPath,
      data: {},
    });
  }
  for (const retained of legacyMarkerRecovery.retained) {
    startupDiagnostics.push({
      phase: 'app_log_legacy_marker_retained',
      resourcePath: retained.markerPath,
      data: {
        reason: retained.reason,
        ...(retained.message === undefined ? {} : { message: retained.message }),
      },
    });
  }
  await recoverAppLogResourcesAfterDaemonLock({
    sessionsDir,
    gateway: input.gateway,
    scope: createRecoveryPlatformScope(),
    onDiagnostic: (diagnostic) => startupDiagnostics.push(diagnostic),
  });
}
