import type { DestinationTunnelHAREntry } from '@limrun/api/destination-tunnel-har';
import type {
  NetworkDumpInput,
  NetworkDumpResult,
  NetworkProviderEntry,
} from '@agent-device/contracts/network-runtime';
import {
  foldNetworkHeaders,
  projectNetworkProviderEntry,
} from '@agent-device/capture-kit/network-redaction';

const LIMRUN_TUNNEL_NETWORK_BACKEND = 'limrun-tunnel';

type DumpProjection = Pick<NetworkDumpInput, 'include' | 'maxPayloadChars'>;

/**
 * What `network dump` answers while a lease's `--provider-network-logs` capture is live: the tunnel requests
 * that started last, newest first, each projected by the requested include mode, redacted, and capped. The
 * capture holds requests in completion order, so they are ordered by start time first.
 */
export function limrunTunnelNetworkDump(
  entries: readonly DestinationTunnelHAREntry[],
  input: Pick<NetworkDumpInput, 'maxEntries' | 'include' | 'maxPayloadChars'>,
): Extract<NetworkDumpResult, Readonly<{ source: 'provider' }>> {
  const recent = byStartTime(entries).slice(-input.maxEntries).reverse();
  return {
    source: 'provider',
    backend: LIMRUN_TUNNEL_NETWORK_BACKEND,
    entries: recent.map((entry) => shownNetworkEntry(entry, input)),
    notes:
      recent.length === 0
        ? ['No requests have passed through the Limrun network capture yet.']
        : [],
  };
}

/** One captured request as it may be shown: redacted, capped, and only what the include mode asks for. */
export function shownNetworkEntry(
  entry: DestinationTunnelHAREntry,
  projection: DumpProjection,
): NetworkProviderEntry {
  return projectNetworkProviderEntry(providerEntry(entry, projection), projection);
}

/** Headers are read only when the dump shows them. */
function providerEntry(
  entry: DestinationTunnelHAREntry,
  { include, maxPayloadChars }: DumpProjection,
): NetworkProviderEntry {
  const { request, response, _limrun: limrun } = entry;
  const requestBody = harBody(request.postData?.text, limrun.requestBodyEncoding);
  const responseBody = harBody(response.content?.text, response.content?.encoding);
  // The capture keeps at most its body limit of each body; a cut body says so.
  const metadata = {
    ...(limrun.error === undefined ? {} : { error: limrun.error }),
    ...(limrun.requestBodyTruncated ? { requestBodyTruncated: true } : {}),
    ...(limrun.responseBodyTruncated ? { responseBodyTruncated: true } : {}),
  };
  return {
    timestamp: entry.startedDateTime,
    method: request.method,
    url: request.url,
    status: response.status,
    ...(entry.time < 0 ? {} : { durationMs: Math.round(entry.time) }),
    ...(include === 'headers' || include === 'all'
      ? {
          requestHeaders: foldNetworkHeaders(request.headers, maxPayloadChars),
          responseHeaders: foldNetworkHeaders(response.headers, maxPayloadChars),
        }
      : {}),
    ...(requestBody === undefined ? {} : { requestBody }),
    ...(responseBody === undefined ? {} : { responseBody }),
    ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
  };
}

/** Oldest start first. The sort is stable, so requests that started at once keep their completion order. */
function byStartTime(
  entries: readonly DestinationTunnelHAREntry[],
): readonly DestinationTunnelHAREntry[] {
  return entries
    .map((entry) => ({ entry, started: Date.parse(entry.startedDateTime) || 0 }))
    .sort((left, right) => left.started - right.started)
    .map(({ entry }) => entry);
}

/** A base64 body is not readable text, so the dump names its size instead of printing it. */
function harBody(text: string | undefined, encoding: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  return encoding === 'base64' ? `[base64 body, ${text.length} chars]` : text;
}
