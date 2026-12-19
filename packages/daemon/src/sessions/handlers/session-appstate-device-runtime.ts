import { appStateUse } from '@agent-device/contracts/platform-runtime-operations';
import {
  isIosFamily,
  isMacOs,
  publicPlatformString,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { resolveDeviceReadinessInput } from '../../core/device-readiness-input.ts';
import { composeAndroidEmulatorLaunchStop } from '../android-emulator-launch-stop.ts';
import { requestCwd } from '../../core/context.ts';
import { admitRuntimeUse } from '../../core/runtime-admission.ts';
import type { RuntimeCommandHandlerParams } from '../../core/session-runtime-admission.ts';
import {
  appStateSessionNotFoundResponse,
  appleSessionRequiredRefusal,
} from './session-appstate-apple-session.ts';

/**
 * The foreground app a device runtime reports for a non-session target. Apple devices never
 * answer here — they require the session the runner is attached to — so only runtimes whose owner
 * admits `appState` (the local Android and HarmonyOS runtimes on devices and emulators, and the
 * Limrun Android runtime today) get their readiness warmed and queried.
 */
export async function queryDeviceRuntimeAppState(
  params: RuntimeCommandHandlerParams,
  device: DeviceInfo,
  namedSessionMissing: boolean,
): Promise<DaemonResponse> {
  if (isIosFamily(device) || isMacOs(device)) {
    // The admission-time fact (see AppStateTargetDecision): resolution already succeeded, so the
    // only question left is whether this request was admitted without the session it names. A
    // request that named no session keeps the plain session-required refusal.
    if (namedSessionMissing) {
      return appStateSessionNotFoundResponse(params.req, params.sessionName, device.platform);
    }
    return appleSessionRequiredRefusal(isMacOs(device) ? 'macos' : 'ios');
  }
  const flags = params.req.flags ?? {};
  const admitted = await admitRuntimeUse({
    command: 'appstate',
    device,
    use: appStateUse,
    inspectFacts: params.inspectFacts,
    platformServices: params.platformServices,
    bindDevice: params.bindDevice,
  });
  if (admitted.type === 'response') return admitted.response;
  const runtime = admitted.runtime;
  await runtime.operations.ensureReady(
    resolveDeviceReadinessInput({
      flags,
      env: params.host.env,
      // #4993: an appstate read that boots a stopped emulator settles a failed boot's launch
      // through the one stop that proves no other session or claim owns it before it signals.
      stopUnownedAndroidEmulatorLaunch: composeAndroidEmulatorLaunchStop({
        sessionStore: params.sessionStore,
        sessionName: params.sessionName,
        workspace: requestCwd(params.req, params.host),
        deviceShutdownDenied: params.deviceShutdownDenied === true,
        launchedProcess: params.platformServices.launchedDeviceProcess,
      }),
    }),
  );
  const state = await runtime.operations.appState();
  return {
    ok: true,
    data: {
      platform: publicPlatformString(device),
      package: state.package,
      activity: state.activity,
    },
  };
}
