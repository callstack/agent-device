import type { DeviceReadinessRuntimeHost } from '@agent-device/contracts/device-readiness-runtime';
import { getDiagnosticsMeta } from '@agent-device/host-kit/diagnostics';
import { getRequestSignal } from '@agent-device/host-kit/request';

export function createAppleAutomationKeepHotHost(): DeviceReadinessRuntimeHost['appleAutomation'] {
  return Object.freeze({
    keepHot: (device, { logPath, traceLogPath, verbose } = {}) => {
      const buildRequest = getRequestSignal(getDiagnosticsMeta().requestId);
      void import('@agent-device/platform-apple/runner/operations')
        .then(({ prewarmAppleRunnerCache }) =>
          prewarmAppleRunnerCache(device, { buildRequest, logPath, traceLogPath, verbose }),
        )
        .catch(() => {});
    },
    wasRecentlyObservedBooted: async (device) => {
      const { wasSimulatorRecentlyObservedBooted } =
        await import('@agent-device/platform-apple/simulator');
      return wasSimulatorRecentlyObservedBooted(device);
    },
    markBooted: (device) => {
      void import('@agent-device/platform-apple/simulator')
        .then(({ markSimulatorBooted }) => markSimulatorBooted(device))
        .catch(() => {});
    },
  });
}
