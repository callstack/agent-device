import { OPEN_LAUNCH_ARGUMENTS_SUBJECT } from '@agent-device/contracts/application-lifecycle-runtime';
import type { CommandFlags } from '@agent-device/contracts/command';
import {
  runtimeSubjectFact,
  type RuntimeOperationUnavailability,
} from '@agent-device/contracts/platform-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { EnvMap } from '@agent-device/kernel/source-value';
import type { DaemonRequest } from '../core/daemon-request.ts';
import { resolveOpenTargetDeviceOptions } from '../core/open-target-device-resolution.ts';
import { resolveRequestTargetDevice } from '../core/request-device-resolution.ts';
import type { InspectDeviceRuntimeFacts } from '../core/request-runtime-binding.ts';

/**
 * The read-only launch-argument capability a replay backend consults before it dispatches a
 * launch that carries arguments (#5733): the refusal the `open` would meet, or `undefined` when
 * nothing refuses them.
 *
 * The device is read lazily, at the first launch that carries arguments: the session's own device
 * when a session exists, and otherwise the device the launch itself would resolve. The resolution
 * runs under the launch's own request shape — the request's inherited scope beside the launch's
 * flags — because that is the exact input the `open` dispatch resolves, so the facts are read
 * for the device the launch reaches. An unresolvable device raises the resolution's own error
 * before any mutation, which is the error the launch would have met after them.
 */
export type ReadLaunchArgumentRefusal = (
  launch: Readonly<{ target: string | undefined; flags: CommandFlags | undefined }>,
) => Promise<RuntimeOperationUnavailability | undefined>;

export function createLaunchArgumentRefusalProbe(params: {
  inspectFacts: InspectDeviceRuntimeFacts;
  /** The replay request the launch dispatches under: its scope carries lease, pin, and web identity. */
  req: DaemonRequest;
  env: EnvMap;
  /** The replay session's device at call time; an earlier step's open names it. */
  sessionDevice: () => DeviceInfo | undefined;
}): ReadLaunchArgumentRefusal {
  return async ({ target, flags }) => {
    const launchFlags = flags ?? params.req.flags ?? {};
    const device =
      params.sessionDevice() ??
      (await resolveRequestTargetDevice(
        { ...params.req, flags: launchFlags },
        resolveOpenTargetDeviceOptions(
          { ...params.req, positionals: target ? [target] : [], flags: launchFlags },
          params.env,
        ),
        launchFlags,
      ));
    const facts = await params.inspectFacts(device, ['openApplication']);
    const fact = runtimeSubjectFact(
      facts.operations.openApplication,
      OPEN_LAUNCH_ARGUMENTS_SUBJECT,
    );
    return fact.available ? undefined : fact;
  };
}
