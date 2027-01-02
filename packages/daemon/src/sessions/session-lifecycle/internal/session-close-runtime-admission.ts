import {
  closeAppOnlyRuntimeUse,
  closeApplicationRuntimeUse,
  closeApplicationWithRuntimeHintClearUse,
} from '@agent-device/contracts/application-lifecycle-runtime-plan';
import type { BoundDeviceRuntime } from '@agent-device/contracts/platform-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { admitRuntimeUse, type RuntimeAdmissionBindings } from '../../../core/runtime-admission.ts';

export type CloseRuntime =
  | BoundDeviceRuntime<typeof closeAppOnlyRuntimeUse>
  | BoundDeviceRuntime<typeof closeApplicationRuntimeUse>
  | BoundDeviceRuntime<typeof closeApplicationWithRuntimeHintClearUse>;

export function admitCloseRuntime(
  params: RuntimeAdmissionBindings & {
    device: DeviceInfo;
    clearRuntimeHints: boolean;
    appOnly?: boolean;
  },
) {
  const request = { ...params, command: 'close' };
  if (params.appOnly) return admitRuntimeUse({ ...request, use: closeAppOnlyRuntimeUse });
  return params.clearRuntimeHints
    ? admitRuntimeUse({ ...request, use: closeApplicationWithRuntimeHintClearUse })
    : admitRuntimeUse({ ...request, use: closeApplicationRuntimeUse });
}

/**
 * A provider that cannot stop another app now refuses here, before any teardown, so the session
 * stays intact and the close can run again.
 */
export async function requireReadyForNamedClose(
  { owner, operations }: CloseRuntime,
  app: string | undefined,
  sessionApp: string | undefined,
): Promise<void> {
  if (owner.kind !== 'provider-runtime' || !app || app === sessionApp) return;
  await operations.ensureReady?.({});
}
