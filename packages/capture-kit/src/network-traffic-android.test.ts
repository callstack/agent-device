import assert from 'node:assert/strict';
import { test } from 'vitest';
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

test.each([
  ['POST https://api.example.com/profile/login status=500 duration=90', ''],
  [
    'POST https://api.example.com/login packet id 42 status=500 duration=90',
    'status=204 duration=12',
  ],
  ['{"method":"POST","url":"https://api.example.com/login","status":500,"duration":90}', ''],
])('ignores Android metadata from a different URL: %s', (other, response) => {
  const { dump } = readRecentNetworkTrafficFromText(
    [other, 'GET https://api.example.com/profile', '', response].join('\n'),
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

  const profile = dump.entries.find((entry) => entry.url === 'https://api.example.com/profile');
  assert.ok(profile);
  assert.equal(profile.status, response ? 204 : undefined);
  assert.equal(profile.durationMs, response ? 12 : undefined);
  assert.equal(profile.packetId, undefined);
});

test('stops backward Android scan at a preceding request URL', () => {
  const { dump } = readRecentNetworkTrafficFromText(
    [
      '03-31 17:43:32.100 D/GIBSDK (17434): [NetworkAgent] packet id 111 total elapsed request/response time, ms: 90; response code: 500;',
      '03-31 17:43:32.101 D/GIBSDK (17434): URL: https://api.example.com/login',
      '03-31 17:43:32.200 D/GIBSDK (17434): [NetworkAgent] packet id 222 total elapsed request/response time, ms: 12; response code: 200;',
      '03-31 17:43:32.201 D/GIBSDK (17434): URL: https://api.example.com/profile',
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

  const profile = dump.entries.find((entry) => entry.url === 'https://api.example.com/profile');
  assert.ok(profile);
  assert.equal(profile.packetId, '222');
  assert.equal(profile.status, 200);
  assert.equal(profile.durationMs, 12);
});

test('stops forward Android scan at a following request URL', () => {
  const { dump } = readRecentNetworkTrafficFromText(
    [
      'GET https://api.example.com/profile',
      'POST https://api.example.com/login',
      'status=500 duration=90',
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

  const profile = dump.entries.find((entry) => entry.url === 'https://api.example.com/profile');
  assert.ok(profile);
  assert.equal(profile.status, undefined);
  assert.equal(profile.durationMs, undefined);
});

test('stops forward Android scan at a following JSON request entry with headers', () => {
  const { dump } = readRecentNetworkTrafficFromText(
    [
      'GET https://api.example.com/profile',
      '{"url":"https://api.example.com/login","headers":{}}',
      'status=500 duration=90',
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

  const profile = dump.entries.find((entry) => entry.url === 'https://api.example.com/profile');
  const login = dump.entries.find((entry) => entry.url === 'https://api.example.com/login');
  assert.ok(profile);
  assert.equal(profile.status, undefined);
  assert.equal(profile.durationMs, undefined);
  assert.ok(login);
  assert.equal(login.status, 500);
  assert.equal(login.durationMs, 90);
});

test('stops Android scan at another network entry with the same URL', () => {
  const { dump } = readRecentNetworkTrafficFromText(
    [
      'GET https://api.example.com/profile status=500 duration=90',
      'GET https://api.example.com/profile',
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

  const pending = dump.entries.find((entry) => entry.line === 2);
  assert.ok(pending);
  assert.equal(pending.status, undefined);
  assert.equal(pending.durationMs, undefined);
});

test.each([
  [
    'Request: GET https://api.example.com/profile',
    'Response: https://api.example.com/profile status=500 duration=90',
    500,
    90,
  ],
  [
    '--> GET https://api.example.com/profile',
    '<-- GET https://api.example.com/profile status=200 duration=12',
    200,
    12,
  ],
])(
  'keeps Android response metadata for the same request: %s',
  (requestLine, responseLine, expectedStatus, expectedDurationMs) => {
    const { dump } = readRecentNetworkTrafficFromText([requestLine, responseLine].join('\n'), {
      path: '/sessions/one/app.log',
      exists: true,
      backend: 'android',
      maxEntries: 5,
      include: 'summary',
      maxPayloadChars: 2048,
      maxScanLines: 100,
    });

    const request = dump.entries.find((entry) => entry.line === 1);
    assert.ok(request);
    assert.equal(request.status, expectedStatus);
    assert.equal(request.durationMs, expectedDurationMs);
  },
);

test.each([
  'Origin: https://app.example.com',
  'headers: {"Referer": "https://app.example.com/page"}',
  '{"payload":{"url":"https://app.example.com/page"}}',
  'payload: {"url": "https://app.example.com/page"}',
  '{"payload":{"method":"POST","url":"https://app.example.com/page"}}',
  'payload: {"method":"POST","url":"https://app.example.com/page"}',
  '{"payload":{"method":"POST","url":"https://app.example.com/page","status":500}}',
  'payload: {"method":"POST","url":"https://app.example.com/page","status":500}',
  '03-31 17:43:32.200 D/GIBSDK (17434): method: onResponse',
])('does not stop Android scan at non-entry line: %s', (middleLine) => {
  const { dump } = readRecentNetworkTrafficFromText(
    ['GET https://api.example.com/profile', middleLine, 'status=200 duration=12'].join('\n'),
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

  const profile = dump.entries.find((entry) => entry.url === 'https://api.example.com/profile');
  assert.ok(profile);
  assert.equal(profile.status, 200);
  assert.equal(profile.durationMs, 12);
});

test('prefers root JSON status over nested payload status in Android scan', () => {
  const { dump } = readRecentNetworkTrafficFromText(
    ['GET https://api.example.com/profile', '{"payload":{"status":500},"status":200}'].join('\n'),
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

  const profile = dump.entries.find((entry) => entry.url === 'https://api.example.com/profile');
  assert.ok(profile);
  assert.equal(profile.status, 200);
});

test('stops forward Android scan at same-URL request with only nested payload status', () => {
  const { dump } = readRecentNetworkTrafficFromText(
    [
      'GET https://api.example.com/profile',
      '{"method":"GET","url":"https://api.example.com/profile","payload":{"status":500}}',
      'status: 201 duration: 42',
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

  const first = dump.entries.find((entry) => entry.line === 1);
  const second = dump.entries.find((entry) => entry.line === 2);
  assert.ok(first);
  assert.equal(first.status, undefined);
  assert.equal(first.durationMs, undefined);
  assert.ok(second);
  assert.equal(second.durationMs, 42);
});

test('keeps forward Android scan through same-URL JSON response with root responseCode', () => {
  const { dump } = readRecentNetworkTrafficFromText(
    [
      'GET https://api.example.com/profile',
      '{"url":"https://api.example.com/profile","responseCode":500}',
      'duration=90',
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

  const first = dump.entries.find((entry) => entry.line === 1);
  assert.ok(first);
  assert.equal(first.status, 500);
  assert.equal(first.durationMs, 90);
});
