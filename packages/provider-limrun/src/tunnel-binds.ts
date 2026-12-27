import type { DestinationTunnelSelectorReport } from '@limrun/api/destination-tunnel';

/**
 * The selectors a destination tunnel could not bind anywhere. A selector that reports binds needs at least one
 * that is `ok`; a selector without bind reports needs no local listener.
 */
export function unboundTunnelSelectors(
  reports: readonly DestinationTunnelSelectorReport[],
): DestinationTunnelSelectorReport[] {
  return reports.filter(
    (report) =>
      report.binds !== undefined &&
      report.binds.length > 0 &&
      !report.binds.some((bind) => bind.status === 'ok'),
  );
}
