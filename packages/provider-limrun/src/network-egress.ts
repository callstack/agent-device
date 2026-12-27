import { validateDestinationTunnelSelectors } from '@limrun/api/destination-tunnel';
import { errorMessage } from '@agent-device/kernel/errors';
import type { LimrunCaptureLifecycle } from './capture-lifecycle.ts';
import { egressRouteRefused, readLimrunEgressHosts } from './egress-hosts.ts';
import type { LimrunLeaseOwner } from './lease-ownership.ts';
import { limrunTunnelStartFailure, type LimrunHarTunnelClient } from './network-har.ts';
import { unboundTunnelSelectors } from './tunnel-binds.ts';

/**
 * The Limrun egress route: the instance's one destination tunnel, opened for exactly the hosts that
 * `--provider-egress-hosts` lists, so their traffic leaves through the daemon host. Nothing is inspected or
 * kept, so certificate-pinned and HTTP/1.1-only hosts connect and no HAR exists. It shares the tunnel slot
 * the capture uses, so the capture lifecycle starts and ends it. `selectors` is the canonical host set it
 * routes, which a repeat allocation must name again to keep it.
 */
export type LimrunEgressRoute = Readonly<{
  phase: 'routing';
  selectors: readonly string[];
  close(): void;
}>;

export type LimrunEgressRouteFailure = Readonly<{
  reason: 'invalid-hosts' | 'tunnel-in-use' | 'tunnel-start-failed';
  message: string;
}>;

/**
 * Opens the instance's destination tunnel for exactly `hosts`, with inspection off. A selector the tunnel
 * could not bind anywhere would leave its host unrouted, so the tunnel is closed and the route refused.
 */
export async function startLimrunEgressRoute(
  client: LimrunHarTunnelClient,
  hosts: readonly string[],
): Promise<
  Readonly<{ ok: true; route: LimrunEgressRoute }> | (LimrunEgressRouteFailure & { ok: false })
> {
  let selectors: string[];
  try {
    selectors = validateDestinationTunnelSelectors(hosts);
  } catch (error) {
    return { ok: false, reason: 'invalid-hosts', message: errorMessage(error) };
  }
  let tunnel: Awaited<ReturnType<LimrunHarTunnelClient['startTunnel']>>;
  try {
    tunnel = await client.startTunnel({ selectors, inspection: { enabled: false } });
  } catch (error) {
    return { ok: false, reason: limrunTunnelStartFailure(error), message: errorMessage(error) };
  }
  const unbound = unboundTunnelSelectors(tunnel.selectors);
  if (unbound.length > 0) {
    tunnel.close();
    const names = unbound.map((report) => report.value).join(', ');
    return { ok: false, reason: 'tunnel-start-failed', message: `Limrun could not bind ${names}` };
  }
  return { ok: true, route: { phase: 'routing', selectors, close: () => tunnel.close() } };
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
  const listed = readLimrunEgressHosts(flags);
  if (listed === undefined) return;
  // Canonical before the lease's tunnel is asked, so a repeat allocation compares the hosts the route has.
  let hosts: string[];
  try {
    hosts = validateDestinationTunnelSelectors(listed);
  } catch (error) {
    throw egressRouteRefused({ reason: 'invalid-hosts', message: errorMessage(error) });
  }
  const started = await captures.start(owner, { kind: 'egress', hosts });
  if (started.tunnel?.phase === 'routing' || owner.state.phase === 'releasing') return;
  throw egressRouteRefused(started.refused);
}
