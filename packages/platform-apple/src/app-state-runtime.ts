import type {
  AppStateInteractorResolver,
  AppStateRuntimeInput,
  AppStateRuntimeOperations,
  AppStateRuntimeResult,
} from '@agent-device/contracts/app-state-runtime';
import { invalidRuntimeContract } from '@agent-device/contracts/runtime-contract-error';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { SimulatorLaunch } from './launch-exit-reason.ts';

/**
 * Binds the runner's read of the session app's state for the lifetime of a request binding, on the
 * `Interactor` seam the point reads use. The read never starts a runner: with no live runner session
 * (a bridge simulator right after `open`, an idle-stopped runner, a device whose runner is down) it
 * answers nothing and the session record alone answers upstream. That is what keeps `appState` on
 * the simulator host in the runner-demand table, since it demands no runner of its own. A session
 * with no bundle id (one opened from a URL) has no app for the runner to read, so it answers nothing
 * too.
 */
export function bindAppleAppStateRuntime(
  host: {
    appleApplications: Pick<PlatformRuntimeHost['appleApplications'], 'hasLiveRunnerSession'>;
  },
  params: Readonly<{
    device: DeviceInfo;
    signal: AbortSignal;
    resolveInteractor: AppStateInteractorResolver;
    /** Only an owner that can read why a launch ended passes it. */
    readExitReason?: (launch: SimulatorLaunch) => Promise<string | undefined>;
  }>,
): AppStateRuntimeOperations {
  return Object.freeze({
    appState: async (input?: AppStateRuntimeInput): Promise<AppStateRuntimeResult> => {
      params.signal.throwIfAborted();
      if (!input?.appBundleId) return {};
      if (!(await host.appleApplications.hasLiveRunnerSession(params.device, {}))) return {};
      const interactor = await params.resolveInteractor(params.device, {
        appBundleId: input?.appBundleId,
        signal: params.signal,
      });
      if (typeof interactor.appState !== 'function') {
        // Facts advertised the read but the interactor cannot perform it: a contract bug (ADR 0019
        // §2), not a refusal, so nothing upstream may answer from the session record instead.
        throw invalidRuntimeContract(
          'Runtime owner advertised appState without an interactor implementation',
        );
      }
      const state = await interactor.appState();
      const { appBundleId, launchedAtMs } = input;
      if (state.applicationState !== 'notRunning' || launchedAtMs === undefined) return state;
      return { ...state, exitReason: await params.readExitReason?.({ appBundleId, launchedAtMs }) };
    },
  });
}
