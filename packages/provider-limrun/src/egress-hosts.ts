import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { LimrunEgressRouteFailure } from './network-egress.ts';

/** The destination tunnel's own limit on domain selectors. */
const LIMRUN_EGRESS_MAX_DOMAINS = 64;

/** Why Limrun refuses a `--provider-egress-hosts` request. */
const LIMRUN_EGRESS_REASONS = {
  // The --provider-egress-hosts list has an empty entry, such as a doubled or trailing comma.
  emptyEntry: { reason: 'limrun_egress_empty_entry' },
  // The --provider-egress-hosts list names more than 64 domains, the destination tunnel's limit.
  tooManyDomains: { reason: 'limrun_egress_too_many_domains' },
  // Egress routing and network capture were both asked for; an instance has one destination tunnel.
  withCapture: { reason: 'limrun_egress_with_capture' },
  // The lease already routes, or is opening a route for, another --provider-egress-hosts list.
  hostsChanged: { reason: 'limrun_egress_hosts_changed' },
  // The destination tunnel refused an entry of the --provider-egress-hosts list as a host.
  invalidHosts: { reason: 'limrun_egress_invalid_hosts' },
  // The destination tunnel for the egress route could not be opened.
  routeFailed: { reason: 'limrun_egress_route_failed' },
} as const satisfies ReasonTable<'limrun provider'>;

/**
 * The tunnel selectors one `--provider-egress-hosts` value names, or nothing when it is unset. The
 * list is routed as given: nothing is added to it.
 */
export function readLimrunEgressHosts(
  flags: Readonly<{ providerEgressHosts?: unknown; providerNetworkLogs?: unknown }> | undefined,
): string[] | undefined {
  const value = flags?.providerEgressHosts;
  if (typeof value !== 'string') return undefined;
  if (flags?.providerNetworkLogs === true) throw egressWithCaptureRefused();
  const hosts = value.split(',').map((host) => host.trim());
  if (hosts.some((host) => host === '')) {
    throw new AppError('INVALID_ARGS', '--provider-egress-hosts has an empty entry.', {
      reason: LIMRUN_EGRESS_REASONS.emptyEntry.reason,
      hint: 'Pass comma-separated hosts, such as api.example.com,*.example.com.',
    });
  }
  // A selector with a port is a route; every other selector is a domain.
  const domains = hosts.filter((host) => !host.includes(':')).length;
  if (domains > LIMRUN_EGRESS_MAX_DOMAINS) {
    throw new AppError(
      'INVALID_ARGS',
      `--provider-egress-hosts names ${domains} domains; Limrun routes at most ${LIMRUN_EGRESS_MAX_DOMAINS}.`,
      {
        reason: LIMRUN_EGRESS_REASONS.tooManyDomains.reason,
        limit: LIMRUN_EGRESS_MAX_DOMAINS,
        hint: 'Combine hosts under a wildcard such as *.example.com.',
      },
    );
  }
  return hosts;
}

/** Egress routing and network capture asked of one instance, which has one destination tunnel. */
export function egressWithCaptureRefused(): AppError {
  return new AppError(
    'INVALID_ARGS',
    '--provider-egress-hosts cannot be combined with --provider-network-logs.',
    {
      reason: LIMRUN_EGRESS_REASONS.withCapture.reason,
      hint: 'A Limrun instance has one destination tunnel. Use --provider-network-logs --provider-network-hosts <hosts> to capture traffic, or --provider-egress-hosts <hosts> to route it without capture.',
    },
  );
}

/** The lease's one tunnel already routes another host list, which a repeat allocation cannot change. */
export function egressHostsChangedRefused(): AppError {
  return new AppError(
    'INVALID_ARGS',
    '--provider-egress-hosts names other hosts than the route this lease already has.',
    {
      reason: LIMRUN_EGRESS_REASONS.hostsChanged.reason,
      hint: 'Pass the same --provider-egress-hosts list, or close the session and connect again with the new list.',
    },
  );
}

/** The egress route did not open, so the listed hosts would not leave through the daemon host. */
export function egressRouteRefused(refused: LimrunEgressRouteFailure | undefined): AppError {
  const invalid = refused?.reason === 'invalid-hosts';
  return new AppError(
    invalid ? 'INVALID_ARGS' : 'COMMAND_FAILED',
    `Limrun could not route --provider-egress-hosts through the daemon host${refused ? `: ${refused.message}` : '.'}`,
    {
      reason: invalid
        ? LIMRUN_EGRESS_REASONS.invalidHosts.reason
        : LIMRUN_EGRESS_REASONS.routeFailed.reason,
      ...(refused ? { tunnelFailure: refused.reason } : {}),
      hint: invalid
        ? 'Pass exact hosts, wildcards such as *.example.com, or localhost:<port> routes.'
        : 'Retry the command. Keep the machine running the daemon connected.',
    },
  );
}
