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
        url: 'https://api.example.test/items/3?token=[REDACTED]',
        status: 201,
        durationMs: 13,
      },
      {
        timestamp: '2026-12-08T10:00:02.000Z',
        method: 'POST',
        url: 'https://api.example.test/items/2?token=[REDACTED]',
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
    response: {
      ...harEntry(1).response,
      content: { size: 4, mimeType: 'image/png', text: 'iVBORw==', encoding: 'base64' },
    },
  });
  const [entry] = limrunTunnelNetworkDump([binary], {
    maxEntries: 1,
    include: 'body',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  }).entries;
  expect(entry?.responseBody).toBe('[base64 body, 8 chars]');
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
