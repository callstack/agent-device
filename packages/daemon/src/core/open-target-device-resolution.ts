import type { EnvMap } from '@agent-device/kernel/source-value';
import type { ResolveTargetDeviceOptions } from '@agent-device/device-selection/dispatch-resolve';
import { buildOpenTargetDeviceResolutionOptions } from '@agent-device/device-selection/open-target';
import type { DaemonRequest } from './daemon-request.ts';
import { resolveCommandAndroidAvdSelection } from './daemon-command-registry.ts';
import { resolveLeaseScope } from './lease-context.ts';

/**
 * The device resolution of an `open` request. The request lock, bounded claim recovery, provider
 * context and the open handler all resolve through here, so they select the same device.
 * A stopped AVD is a candidate only when `--device` names a device: device ranking prefers a
 * virtual device over a booted one, so an unnamed open would otherwise boot a stopped AVD over a
 * running phone.
 */
export function resolveOpenTargetDeviceOptions(
  req: Pick<DaemonRequest, 'positionals' | 'flags' | 'meta' | 'internal'>,
  env: EnvMap,
): ResolveTargetDeviceOptions {
  return {
    ...buildOpenTargetDeviceResolutionOptions(
      req.positionals?.[0],
      env,
      req.flags?.surface,
      req.flags?.device ? resolveCommandAndroidAvdSelection('open') : 'running-only',
    ),
    ...(mayPickIphone(req) ? { coldPick: { command: 'open' } } : {}),
  };
}

/** Only without a lease or a proxy, whose device is another one, and without any device selector. */
function mayPickIphone(req: Pick<DaemonRequest, 'flags' | 'meta' | 'internal'>): boolean {
  const { leaseId, leaseProvider, deviceKey } = resolveLeaseScope(req);
  const { platform, udid, device, serial } = req.flags ?? {};
  const bound = req.internal?.publicNetworkOnly || leaseId || leaseProvider || deviceKey;
  return platform === 'ios' && !bound && [udid, device, serial].every((id) => id === undefined);
}
