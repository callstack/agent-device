import { expect, test } from 'vitest';
import { harEntry } from './network-dump.fixtures.ts';
import { limrunTunnelNetworkDump } from './network-dump.ts';

const MAX_PAYLOAD_CHARS = 2048;

test('lists the newest tunnel requests first, bounded by maxEntries', () => {
  const result = limrunTunnelNetworkDump([harEntry(1), harEntry(2), harEntry(3)], {
    maxEntries: 2,
    include: 'summary',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  });
  expect(result).toEqual({
    source: 'provider',
    backend: 'limrun-tunnel',
    entries: [
      {
        timestamp: '2026-12-08T10:00:03.000Z',
        method: 'POST',
        url: 'https://api.example.test/items/3?REDACTED',
        status: 201,
        durationMs: 13,
      },
      {
        timestamp: '2026-12-08T10:00:02.000Z',
        method: 'POST',
        url: 'https://api.example.test/items/2?REDACTED',
        status: 201,
        durationMs: 13,
      },
    ],
    notes: [],
  });
});

test('maps headers and bodies with redaction when the dump includes them', () => {
  const [entry] = limrunTunnelNetworkDump([harEntry(1)], {
    maxEntries: 1,
    include: 'all',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  }).entries as readonly Record<string, unknown>[];
  expect(entry).toMatchObject({
    requestHeaders: { Authorization: '[REDACTED]', Accept: 'application/json, text/plain' },
    responseHeaders: { 'Content-Type': 'application/json' },
    requestBody: '{"password":"[REDACTED]","n":1}',
    responseBody: '{"ok":1}',
  });
});

test('a request the tunnel could not complete keeps its typed error', () => {
  const failed = harEntry(1, {
    response: { ...harEntry(1).response, status: 0 },
    _limrun: { ...harEntry(1)._limrun, error: 'dial_failed' },
  });
  const [entry] = limrunTunnelNetworkDump([failed], {
    maxEntries: 1,
    include: 'summary',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  }).entries;
  expect(entry).toMatchObject({ status: 0, metadata: { error: 'dial_failed' } });
});

test('a base64 body is named by its size rather than shown', () => {
  const binary = harEntry(1, {
    request: {
      ...harEntry(1).request,
      postData: { mimeType: 'application/octet-stream', text: 'c2VjcmV0LWJvZHk=' },
    },
    response: {
      ...harEntry(1).response,
      content: { size: 4, mimeType: 'image/png', text: 'iVBORw==', encoding: 'base64' },
    },
    _limrun: { ...harEntry(1)._limrun, requestBodyEncoding: 'base64' },
  });
  const [entry] = limrunTunnelNetworkDump([binary], {
    maxEntries: 1,
    include: 'body',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  }).entries;
  expect(entry).toMatchObject({
    requestBody: '[base64 body, 16 chars]',
    responseBody: '[base64 body, 8 chars]',
  });
});

test('an empty capture says no request has passed through it yet', () => {
  expect(
    limrunTunnelNetworkDump([], {
      maxEntries: 25,
      include: 'summary',
      maxPayloadChars: MAX_PAYLOAD_CHARS,
    }),
  ).toMatchObject({
    entries: [],
    notes: ['No requests have passed through the Limrun network capture yet.'],
  });
});

test('header names that are Object prototype keys are kept as plain headers', () => {
  const entry = harEntry(1, {
    response: {
      ...harEntry(1).response,
      headers: [
        { name: 'constructor', value: 'v1' },
        { name: '__proto__', value: 'v2' },
        { name: 'toString', value: 'v3' },
      ],
    },
  });
  const [projected] = limrunTunnelNetworkDump([entry], {
    maxEntries: 1,
    include: 'headers',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  }).entries;
  expect(Object.entries(projected?.responseHeaders ?? {})).toEqual([
    ['constructor', 'v1'],
    ['__proto__', 'v2'],
    ['toString', 'v3'],
  ]);
});

test('a HAR time of -1, which HAR uses for unknown, reports no duration', () => {
  const [projected] = limrunTunnelNetworkDump([harEntry(1, { time: -1 })], {
    maxEntries: 1,
    include: 'summary',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  }).entries;
  expect(projected).not.toHaveProperty('durationMs');
});

test('selects the requests that started last, whatever order they completed in', () => {
  // A slow request that started first completes last, so completion order is not start order.
  const completed = [harEntry(12), harEntry(10), harEntry(11)];
  const result = limrunTunnelNetworkDump(completed, {
    maxEntries: 2,
    include: 'summary',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  });
  expect(result.entries.map((entry) => entry.timestamp)).toEqual([
    harEntry(12).startedDateTime,
    harEntry(11).startedDateTime,
  ]);
});

test('requests that started at once are listed last completed first', () => {
  const { startedDateTime } = harEntry(1);
  const completedFirst = harEntry(2, { startedDateTime });
  const completedLast = harEntry(1, { startedDateTime });
  const result = limrunTunnelNetworkDump([completedFirst, completedLast], {
    maxEntries: 2,
    include: 'summary',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  });
  expect(result.entries.map((entry) => entry.url)).toEqual([
    'https://api.example.test/items/1?REDACTED',
    'https://api.example.test/items/2?REDACTED',
  ]);
});

test('a body the capture cut is marked as cut', () => {
  const cut = harEntry(1, {
    _limrun: { ...harEntry(1)._limrun, requestBodyTruncated: true, responseBodyTruncated: true },
  });
  const [entry] = limrunTunnelNetworkDump([cut], {
    maxEntries: 1,
    include: 'body',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  }).entries;
  expect(entry?.metadata).toEqual({ requestBodyTruncated: true, responseBodyTruncated: true });
});

test('a body is clipped to the payload cap, and a header to what its name leaves of it', () => {
  const long = 'v'.repeat(MAX_PAYLOAD_CHARS + 1);
  const clipped = `${long.slice(0, MAX_PAYLOAD_CHARS)}...<truncated>`;
  const headerRoom = MAX_PAYLOAD_CHARS - JSON.stringify({ 'X-Long': '...<truncated>' }).length;
  const entry = harEntry(1, {
    request: {
      ...harEntry(1).request,
      headers: [{ name: 'X-Long', value: long }],
      postData: { mimeType: 'text/plain', text: long },
    },
  });
  const [projected] = limrunTunnelNetworkDump([entry], {
    maxEntries: 1,
    include: 'all',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  }).entries;
  expect(projected?.requestHeaders).toEqual({
    'X-Long': `${long.slice(0, headerRoom)}...<truncated>`,
  });
  expect(projected?.requestBody).toBe(clipped);
});

test.each(['summary', 'body'] as const)('a %s dump does not read the headers', (include) => {
  const entry = harEntry(1);
  for (const side of [entry.request, entry.response]) {
    Object.defineProperty(side, 'headers', {
      get: () => {
        throw new Error('headers were read');
      },
    });
  }
  expect(() =>
    limrunTunnelNetworkDump([entry], {
      maxEntries: 1,
      include,
      maxPayloadChars: MAX_PAYLOAD_CHARS,
    }),
  ).not.toThrow();
});
