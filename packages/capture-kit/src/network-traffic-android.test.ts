import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import * as values from './network-traffic-value.ts';
import { readRecentNetworkTrafficFromText } from './network-traffic.ts';

test('preserves Android adjacent packet enrichment', () => {
  const { dump } = readRecentNetworkTrafficFromText(
    [
      '03-31 17:43:32.564 V/GIBSDK  (17434): [NetworkAgent]: packet id 23911610 added, queue size: 1',
      '03-31 17:43:32.700 V/OtherTag (17434): unrelated line 1',
      '03-31 17:43:32.800 V/OtherTag (17434): unrelated line 2',
      '03-31 17:43:32.900 V/OtherTag (17434): unrelated line 3',
      '03-31 17:43:33.000 V/OtherTag (17434): unrelated line 4',
      '03-31 17:43:33.031 D/GIBSDK  (17434): [NetworkAgent] packet id 23911610 total elapsed request/response time, ms: 377; response code: 200;',
      '03-31 17:43:33.032 D/GIBSDK  (17434): URL: https://api.example.com/fixture',
    ].join('\n'),
    {
      path: '/sessions/one/app.log',
      exists: true,
      backend: 'android',
      maxEntries: 5,
      include: 'summary',
      maxPayloadChars: 2048,
      maxScanLines: 100,
    },
  );

  assert.deepEqual(dump.entries[0], {
    method: undefined,
    url: 'https://api.example.com/fixture',
    status: 200,
    timestamp: '03-31 17:43:33.032',
    packetId: '23911610',
    durationMs: 377,
    raw: '03-31 17:43:33.032 D/GIBSDK  (17434): URL: https://api.example.com/fixture',
    line: 7,
  });
});

const url = 'https://api.example.com/profile';
const pending = `--> GET ${url}`;
const failed = `POST ${url}/login status=500 duration=90`;
const json = JSON.stringify({ method: 'POST', url: `${url}/login`, status: 500, duration: 90 });

function readRequest(request: string, ...lines: string[]) {
  const { dump } = readRecentNetworkTrafficFromText(lines.join('\n'), {
    path: '/sessions/one/app.log',
    exists: true,
    backend: 'android',
    maxEntries: 5,
    include: 'summary',
    maxPayloadChars: 2048,
    maxScanLines: 100,
  });
  const entry = dump.entries.find((item) => item.raw === request);
  assert.ok(entry);
  return entry;
}

test.each([
  [failed, pending],
  [pending, failed],
  [json, pending],
  [pending, json],
])('takes no status from a neighbour: %s / %s', (...lines) => {
  const entry = readRequest(pending, ...lines);
  assert.equal(entry.status, undefined);
  assert.equal(entry.durationMs, undefined);
});

test.each([
  [pending, `Response: ${url} headers: {"a":"b"} status=200 duration=12`],
  [pending, `<-- GET ${url} {"ok":true} status=200 duration=12`],
  [`${pending}?header=1`, `<-- GET ${url}?header=1 status=200 duration=12`],
  [`${pending}?body=1`, `<-- GET ${url}?body=1 status=200 duration=12`],
  [pending, `--> GET ${url}/other`, `<-- GET ${url} status=200 duration=12`],
  [pending, '', 'status=200 duration=12'],
])('keeps its own status: %s / %s', (request, ...lines) => {
  const entry = readRequest(request, request, ...lines);
  assert.equal(entry.status, 200);
  assert.equal(entry.durationMs, 12);
});

test('overlapping Android request windows decode each JSON record only once', () => {
  const lines = Array.from({ length: 18 }, (_, i) =>
    JSON.stringify({ method: 'GET', url: `${url}/${i}`, status: 200 + i }),
  );
  const parse = vi.spyOn(values, 'parseEmbeddedNetworkJson');
  try {
    const { dump } = readRecentNetworkTrafficFromText(lines.join('\n'), {
      path: 'app.log',
      exists: true,
      backend: 'android',
      maxEntries: lines.length,
    });
    assert.deepEqual(
      dump.entries.map((entry) => [entry.url, entry.status]),
      lines.map((_, i) => [`${url}/${i}`, 200 + i]).reverse(),
    );
    assert.equal(parse.mock.calls.length, lines.length);
  } finally {
    parse.mockRestore();
  }
});

test('a known Android packet gets its outcome without decoding unrelated URLs', () => {
  const parse = vi.spyOn(values, 'parseEmbeddedNetworkJson');
  try {
    const { dump } = readRecentNetworkTrafficFromText(
      [json, 'packet id 42 response code: 204 duration=8', `packet id 42 GET ${url}`].join('\n'),
      { path: 'app.log', exists: true, backend: 'android', maxEntries: 1 },
    );
    assert.equal(dump.entries[0]?.status, 204);
    assert.equal(dump.entries[0]?.durationMs, 8);
    assert.ok(!parse.mock.calls.some(([line]) => line === json));
  } finally {
    parse.mockRestore();
  }
});
