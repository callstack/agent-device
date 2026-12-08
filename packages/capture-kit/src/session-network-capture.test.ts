import { test } from 'vitest';
import assert from 'node:assert/strict';
import type {
  CapturedRequest,
  SessionNetworkCaptureControl,
  SessionNetworkCaptureData,
} from '@agent-device/contracts/session-network-capture';
import { readSessionNetworkCapture } from './session-network-capture.ts';

function entries(requests: CapturedRequest[], limit: number, include: 'summary' | 'headers') {
  const read = readSessionNetworkCapture(
    capture({ requests }),
    { limit, include, appId: APP },
    NOW,
  );
  assert.ok(read.kind === 'dump');
  return read.entries;
}

const NOW = Date.parse('2026-12-08T15:12:00.000Z');
const SINCE = Date.parse('2026-12-08T15:10:02.173Z');

const CONTROL = JSON.stringify({
  version: 1,
  token: 'run-1',
  appId: 'com.benchshop.r1',
  serverUrl: 'http://localhost:8081/',
  startedAt: SINCE - 2_000,
} satisfies SessionNetworkCaptureControl);

function capture(overrides: Partial<SessionNetworkCaptureData> = {}) {
  return {
    control: CONTROL,
    data: JSON.stringify({
      version: 1,
      token: 'run-1',
      heartbeatAt: NOW - 1_000,
      state: 'capturing',
      capturingSince: SINCE,
      requests: [],
      dropped: 0,
      ...overrides,
    } satisfies SessionNetworkCaptureData),
  };
}

const detail: CapturedRequest = {
  requestId: 'r1',
  url: 'http://127.0.0.1:8797/products/p1',
  method: 'GET',
  startedAt: SINCE + 1_000,
  startedTimestamp: 5_000,
  endedTimestamp: 5_004,
  status: 200,
  requestHeaders: { Accept: 'application/json' },
  responseHeaders: { 'Content-Type': 'application/json' },
  responseBody: '{"price":{"amount":3950,"currency":"USD"}}',
};

const APP = 'com.benchshop.r1';
const request = { limit: 25, include: 'body', appId: APP } as const;

test('a session without a capture keeps the app-log reader', () => {
  assert.deepEqual(readSessionNetworkCapture({}, request, NOW), { kind: 'none' });
  assert.deepEqual(readSessionNetworkCapture({ control: CONTROL, data: 'x' }, request, NOW), {
    kind: 'none',
  });
});

test('a capture of another app than the session drives now is ignored', () => {
  const read = readSessionNetworkCapture(
    capture({ requests: [detail] }),
    { ...request, appId: 'com.apple.Preferences' },
    NOW,
  );
  assert.deepEqual(read, { kind: 'none' });
});

test('data without a control record of the same run is ignored, as after a session end', () => {
  const live = capture({ requests: [detail] });
  assert.deepEqual(readSessionNetworkCapture({ data: live.data }, request, NOW), { kind: 'none' });
  const replaced = CONTROL.replace('run-1', 'run-2');
  assert.deepEqual(readSessionNetworkCapture({ ...live, control: replaced }, request, NOW), {
    kind: 'none',
  });
});

test('a live capture answers with its requests and when it started recording', () => {
  const read = readSessionNetworkCapture(capture({ requests: [detail] }), request, NOW);
  assert.ok(read.kind === 'dump');
  assert.deepEqual(read.entries, [
    {
      url: 'http://127.0.0.1:8797/products/p1',
      timestamp: new Date(SINCE + 1_000).toISOString(),
      method: 'GET',
      status: 200,
      durationMs: 4,
      responseBody: '{"price":{"amount":3950,"currency":"USD"}}',
    },
  ]);
  assert.match(read.notes[0] ?? '', /recorded since 2026-12-08T15:10:02\.173Z/);
});

test('include picks headers, bodies, or both, and the newest request comes first', () => {
  const older: CapturedRequest = { requestId: 'r0', url: 'http://api.test/old', endedTimestamp: 1 };
  const [headers] = entries([older, detail], 1, 'headers');
  assert.equal(headers?.url, detail.url);
  assert.deepEqual(headers?.requestHeaders, { Accept: 'application/json' });
  assert.equal(headers?.responseBody, undefined);
  const [summary, second] = entries([older, detail], 2, 'summary');
  assert.equal(summary?.requestHeaders, undefined);
  assert.equal(second?.url, 'http://api.test/old');
});

test('pending and failed requests are labelled', () => {
  const [failed, pending] = entries(
    [
      { requestId: 'p', url: 'http://api.test/slow' },
      {
        requestId: 'f',
        url: 'http://api.test/down',
        endedTimestamp: 2,
        failure: 'net::ERR_FAILED',
      },
    ],
    2,
    'summary',
  );
  assert.deepEqual(failed?.metadata, { failure: 'net::ERR_FAILED' });
  assert.deepEqual(pending?.metadata, { pending: true });
});

test('a disconnected runtime still answers and says so; header dumps say what the stack adds', () => {
  const read = readSessionNetworkCapture(
    capture({ state: 'searching', dropped: 2 }),
    { limit: 5, include: 'all', appId: APP },
    NOW,
  );
  assert.ok(read.kind === 'dump');
  assert.ok(read.notes.some((note) => note.includes('disconnected')));
  assert.ok(read.notes.some((note) => note.includes('2 older requests were dropped')));
  assert.ok(read.notes.some((note) => note.includes('User-Agent')));
});

test('a capture whose worker is gone falls back and says how to restart it', () => {
  const read = readSessionNetworkCapture(capture({ heartbeatAt: NOW - 60_000 }), request, NOW);
  assert.ok(read.kind === 'fallback');
  assert.match(read.note, /Run open for the app again/);
});

test('a runtime that allows one debugger falls back with a note; a search says nothing', () => {
  const single = readSessionNetworkCapture(
    capture({ state: 'unavailable', reason: 'single-debugger' }),
    request,
    NOW,
  );
  assert.ok(single.kind === 'fallback');
  assert.match(single.note, /one debugger connection/);
  assert.deepEqual(
    readSessionNetworkCapture(
      capture({ state: 'searching', capturingSince: undefined }),
      request,
      NOW,
    ),
    { kind: 'none' },
  );
});
