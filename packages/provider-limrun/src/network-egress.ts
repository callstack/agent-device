import { validateDestinationTunnelSelectors } from '@limrun/api/destination-tunnel';
import { errorMessage } from '@agent-device/kernel/errors';
import type { LimrunCaptureLifecycle } from './capture-lifecycle.ts';
import { egressRouteRefused, readLimrunEgressHosts } from './egress-hosts.ts';
import type { LimrunLeaseOwner } from './lease-ownership.ts';
import { limrunTunnelStartFailure, type LimrunHarTunnelClient } from './network-har.ts';

/**
 * The Limrun egress route: the instance's one destination tunnel, opened for exactly the hosts that
 * `--provider-egress-hosts` lists, so their traffic leaves through the daemon host. Nothing is inspected or
 * kept, so certificate-pinned and HTTP/1.1-only hosts connect and no HAR exists. It shares the tunnel slot
 * the capture uses, so the capture lifecycle starts and ends it.
 */
export type LimrunEgressRoute = Readonly<{ phase: 'routing'; close(): void }>;

export type LimrunEgressRouteFailure = Readonly<{
  reason: 'invalid-hosts' | 'tunnel-in-use' | 'tunnel-start-failed';
  message: string;
}>;

/** Opens the instance's destination tunnel for exactly `hosts`, with inspection off. */
export async function startLimrunEgressRoute(
  client: LimrunHarTunnelClient,
  hosts: readonly string[],
): Promise<
  Readonly<{ ok: true; route: LimrunEgressRoute }> | (LimrunEgressRouteFailure & { ok: false })
> {
  const selectors = [...hosts];
  try {
    validateDestinationTunnelSelectors(selectors);
  } catch (error) {
    return { ok: false, reason: 'invalid-hosts', message: errorMessage(error) };
  }
  try {
    const tunnel = await client.startTunnel({ selectors, inspection: { enabled: false } });
    return { ok: true, route: { phase: 'routing', close: () => tunnel.close() } };
  } catch (error) {
    return { ok: false, reason: limrunTunnelStartFailure(error), message: errorMessage(error) };
  }
}

/**
 * Routes the hosts one allocation's flags list, or keeps the route the lease already has. A route that could
 * not open refuses the caller: an app whose backend accepts only the daemon host's network would otherwise
 * fail later with nothing to say why. A first allocation refused here is released by the daemon, which ends
 * the instance. A lease a teardown took is refused by its allocation for that teardown instead.
 */
export async function openLimrunEgressRoute(
  captures: LimrunCaptureLifecycle,
  owner: LimrunLeaseOwner,
  flags: Readonly<Record<string, unknown>>,
): Promise<void> {
  const hosts = readLimrunEgressHosts(flags);
  if (hosts === undefined) return;
  const started = await captures.start(owner, { kind: 'egress', hosts });
  if (started.tunnel?.phase === 'routing' || owner.state.phase === 'releasing') return;
  throw egressRouteRefused(started.refused);
}
