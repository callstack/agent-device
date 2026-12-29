import type { DeviceReadinessRuntimeHost } from '@agent-device/contracts/device-readiness-runtime';
import { getDiagnosticsMeta } from '@agent-device/host-kit/diagnostics';
import { getRequestSignal } from '@agent-device/host-kit/request';

export function createAppleAutomationKeepHotHost(): DeviceReadinessRuntimeHost['appleAutomation'] {
  return Object.freeze({
    keepHot: (device) => {
      const { requestId, runnerLogPath: logPath } = getDiagnosticsMeta();
      const buildRequest = getRequestSignal(requestId);
      void import('@agent-device/platform-apple/runner/operations')
        .then(({ prewarmAppleRunnerCache }) =>
          prewarmAppleRunnerCache(device, { buildRequest, logPath }),
        )
        .catch(() => {});
    },
    wasRecentlyObservedBooted: async (device) => {
      const { wasSimulatorRecentlyObservedBooted } =
        await import('@agent-device/platform-apple/simulator');
      return wasSimulatorRecentlyObservedBooted(device);
    },
    markBooted: (device, bootedByThisRequest) => {
      const { diagnosticId } = getDiagnosticsMeta();
      const holdsProof = () => getDiagnosticsMeta().diagnosticId === diagnosticId;
      void import('@agent-device/platform-apple/simulator')
        .then(({ markSimulatorBooted }) =>
          markSimulatorBooted(device, bootedByThisRequest && diagnosticId ? holdsProof : undefined),
        )
        .catch(() => {});
    },
  });
}
