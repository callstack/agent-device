import type { DestinationTunnelHAREntry } from '@limrun/api/destination-tunnel-har';

const FIRST_START_MS = Date.UTC(2026, 11, 8, 10, 0, 0);
const START_SPACING_MS = 1_000;

/** One completed tunnel request as the HAR assembler hands it over; `index` makes its time and URL distinct. */
export function harEntry(
  index: number,
  overrides: Partial<DestinationTunnelHAREntry> = {},
): DestinationTunnelHAREntry {
  return {
    startedDateTime: new Date(FIRST_START_MS + index * START_SPACING_MS).toISOString(),
    time: 12.6,
    request: {
      method: 'POST',
      url: `https://api.example.test/items/${index}?token=t${index}`,
      httpVersion: 'HTTP/1.1',
      cookies: [],
      headers: [
        { name: 'Authorization', value: 'Bearer secret' },
        { name: 'Accept', value: 'application/json' },
        { name: 'Accept', value: 'text/plain' },
      ],
      queryString: [],
      postData: { mimeType: 'application/json', text: '{"password":"hunter2","n":1}' },
      headersSize: -1,
      bodySize: -1,
    },
    response: {
      status: 201,
      statusText: 'Created',
      httpVersion: 'HTTP/1.1',
      cookies: [],
      headers: [{ name: 'Content-Type', value: 'application/json' }],
      content: { size: 9, mimeType: 'application/json', text: '{"ok":1}' },
      redirectURL: '',
      headersSize: -1,
      bodySize: -1,
    },
    cache: {},
    timings: { send: 0, wait: 0, receive: 0 },
    _limrun: {
      tunnelId: 'tunnel-1',
      selectorId: 'selector-1',
      requestBodyTruncated: false,
      responseBodyTruncated: false,
    },
    ...overrides,
  };
}
