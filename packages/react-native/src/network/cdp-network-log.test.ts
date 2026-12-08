import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  CAPTURE_MAX_REQUESTS,
  NETWORK_MAX_PAYLOAD_CHARS,
  NetworkRequestLog,
  networkDumpEntries,
} from './cdp-network-log.ts';

// Event shapes as React Native 0.86 sends them over the dev server's inspector proxy.
function sent(requestId: string, url: string, seconds = 1796741559.082, extra = {}) {
  return {
    method: 'Network.requestWillBeSent',
    params: {
      requestId,
      request: { url, method: 'GET', headers: {}, ...extra },
      timestamp: seconds,
      wallTime: seconds,
      type: 'Other',
    },
  };
}

function received(requestId: string, status = 200, mimeType = 'application/json') {
  return {
    method: 'Network.responseReceived',
    params: {
      requestId,
      response: { url: '', status, mimeType, headers: { 'Content-Type': mimeType } },
    },
  };
}

function finished(requestId: string, seconds = 1796741559.089) {
  return { method: 'Network.loadingFinished', params: { requestId, timestamp: seconds } };
}

const DETAIL_BODY = JSON.stringify({
  id: 'p1',
  name: 'Desk lamp',
  price: { amount: 3950, currency: 'USD' },
});

test('the duration uses the monotonic timestamp, and the shown time uses wallTime', () => {
  const log = new NetworkRequestLog();
  log.apply({
    method: 'Network.requestWillBeSent',
    params: {
      requestId: 'r1',
      request: { url: 'http://127.0.0.1:8797/products', method: 'GET' },
      timestamp: 5_000.25,
      wallTime: 1796741559.082,
    },
  });
  log.apply(finished('r1', 5_000.265));

  const [entry] = networkDumpEntries(log.list(), { limit: 1, include: 'summary' });
  assert.equal(entry?.timestamp, new Date(1796741559082).toISOString());
  assert.equal(entry?.durationMs, 15);
});

test('a finished request asks for its body, and the dump shows the decoded response', () => {
  const log = new NetworkRequestLog();
  assert.equal(log.apply(sent('r1', 'http://127.0.0.1:8797/products/p1')), undefined);
  log.apply({ method: 'Network.requestWillBeSentExtraInfo', params: { requestId: 'r1' } });
  assert.equal(log.apply(received('r1')), undefined);
  assert.equal(log.apply(finished('r1')), 'r1');
  log.attachBody('r1', { body: Buffer.from(DETAIL_BODY).toString('base64'), base64Encoded: true });

  assert.deepEqual(networkDumpEntries(log.list(), { limit: 25, include: 'body' }), [
    {
      url: 'http://127.0.0.1:8797/products/p1',
      method: 'GET',
      timestamp: new Date(1796741559082).toISOString(),
      status: 200,
      durationMs: 7,
      responseBody: DETAIL_BODY,
    },
  ]);
});

test('include picks headers, bodies, or both, and summary shows neither', () => {
  const log = new NetworkRequestLog();
  log.apply(
    sent('r1', 'http://api.test/cart', 1, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      postData: '{"id":"p1"}',
    }),
  );
  log.apply(received('r1'));
  log.apply(finished('r1', 1.5));
  log.attachBody('r1', { body: '{"ok":true}', base64Encoded: false });
  const [summary] = networkDumpEntries(log.list(), { limit: 1, include: 'summary' });
  const [headers] = networkDumpEntries(log.list(), { limit: 1, include: 'headers' });
  const [all] = networkDumpEntries(log.list(), { limit: 1, include: 'all' });
  assert.equal(summary?.requestHeaders, undefined);
  assert.equal(summary?.responseBody, undefined);
  assert.deepEqual(headers?.requestHeaders, { 'Content-Type': 'application/json' });
  assert.equal(headers?.requestBody, undefined);
  assert.equal(all?.requestBody, '{"id":"p1"}');
  assert.equal(all?.responseBody, '{"ok":true}');
  assert.deepEqual(all?.responseHeaders, { 'Content-Type': 'application/json' });
});

test('the newest requests come first, and the log keeps only the newest ones', () => {
  const log = new NetworkRequestLog();
  for (let index = 0; index < CAPTURE_MAX_REQUESTS + 3; index += 1) {
    log.apply(sent(`r${index}`, `http://api.test/${index}`));
  }
  assert.equal(log.dropped, 3);
  assert.equal(log.list().length, CAPTURE_MAX_REQUESTS);
  assert.deepEqual(
    networkDumpEntries(log.list(), { limit: 2, include: 'summary' }).map((entry) => entry.url),
    [`http://api.test/${CAPTURE_MAX_REQUESTS + 2}`, `http://api.test/${CAPTURE_MAX_REQUESTS + 1}`],
  );
});

test('binary bodies are described, long bodies are cut, and failures are labelled', () => {
  const log = new NetworkRequestLog();
  log.apply(sent('img', 'http://api.test/photo.png'));
  log.apply(received('img', 200, 'image/png'));
  log.apply(finished('img'));
  log.attachBody('img', { body: Buffer.from([1, 2, 3]).toString('base64'), base64Encoded: true });
  log.apply(sent('big', 'http://api.test/list'));
  log.apply(received('big'));
  log.apply(finished('big'));
  log.attachBody('big', { body: 'x'.repeat(NETWORK_MAX_PAYLOAD_CHARS + 10), base64Encoded: false });
  log.apply(sent('down', 'http://api.test/down'));
  log.apply({
    method: 'Network.loadingFailed',
    params: { requestId: 'down', timestamp: 1796741560, errorText: 'net::ERR_FAILED' },
  });
  log.apply(sent('slow', 'http://api.test/slow'));

  const [slow, down, big, img] = networkDumpEntries(log.list(), { limit: 4, include: 'body' });
  assert.equal(img?.responseBody, '<image/png body, 3 bytes>');
  assert.equal(big?.responseBody?.endsWith('...<truncated>'), true);
  assert.equal(big?.responseBody?.length, NETWORK_MAX_PAYLOAD_CHARS + '...<truncated>'.length);
  assert.deepEqual(down?.metadata, { failure: 'net::ERR_FAILED' });
  assert.deepEqual(slow?.metadata, { pending: true });
});

test('a redirect hop replaces the earlier hop of the same request', () => {
  const log = new NetworkRequestLog();
  log.apply(sent('r1', 'http://api.test/old'));
  log.apply(sent('r1', 'http://api.test/new'));
  assert.deepEqual(
    log.list().map((request) => request.url),
    ['http://api.test/new'],
  );
});
