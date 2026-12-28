import type { DestinationTunnelHAREntry } from '@limrun/api/destination-tunnel-har';
import { shownNetworkEntry } from './network-dump.ts';

type HarHeader = Readonly<{ name: string; value: string }>;

/**
 * One HAR 1.2 entry for a reader outside the daemon host. It is written field by field: the times and the body
 * size are the capture's, and all other data is what `network dump` shows. A field that a later SDK adds stays
 * on the host. HAR fields that the dump does not show hold the value HAR gives an unknown one.
 */
export function redactedHarEntry(entry: DestinationTunnelHAREntry, maxTextChars: number) {
  const shown = shownNetworkEntry(entry, { include: 'all', maxPayloadChars: maxTextChars });
  const { blocked, dns, connect, ssl, send, wait, receive } = entry.timings;
  const requestHeaders = harHeaders(shown.requestHeaders);
  const responseHeaders = harHeaders(shown.responseHeaders);
  return {
    startedDateTime: shown.timestamp,
    time: entry.time,
    request: {
      method: shown.method,
      url: shown.url,
      httpVersion: 'unknown',
      cookies: [],
      headers: requestHeaders,
      queryString: [],
      ...(shown.requestBody === undefined
        ? {}
        : { postData: { mimeType: mimeType(requestHeaders), text: shown.requestBody } }),
      headersSize: -1,
      bodySize: -1,
    },
    response: {
      status: shown.status,
      statusText: '',
      httpVersion: 'unknown',
      cookies: [],
      headers: responseHeaders,
      content: {
        size: entry.response.content?.size ?? 0,
        mimeType: mimeType(responseHeaders),
        ...(shown.responseBody === undefined ? {} : { text: shown.responseBody }),
      },
      redirectURL: '',
      headersSize: -1,
      bodySize: -1,
    },
    cache: {},
    timings: { blocked, dns, connect, ssl, send, wait, receive },
    ...(shown.metadata ? { _limrun: shown.metadata } : {}),
  };
}

function harHeaders(headers: Readonly<Record<string, string>> = {}): readonly HarHeader[] {
  return Object.entries(headers).map(([name, value]) => ({ name, value }));
}

function mimeType(headers: readonly HarHeader[]): string {
  return headers.find(({ name }) => name.toLowerCase() === 'content-type')?.value ?? 'x-unknown';
}
