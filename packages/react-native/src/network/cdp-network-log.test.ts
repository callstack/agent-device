import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  NETWORK_CAPTURE_MAX_PAYLOAD_CHARS,
  NETWORK_CAPTURE_MAX_REQUESTS,
} from '@agent-device/contracts/session-network-capture';
import { NetworkRequestLog } from './cdp-network-log.ts';

const keep = (text: string) => text;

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

test('a finished request asks for its body, and the log keeps the decoded response', () => {
  const log = new NetworkRequestLog(keep);
  assert.equal(log.apply(sent('r1', 'http://127.0.0.1:8797/products/p1')), undefined);
  log.apply({ method: 'Network.requestWillBeSentExtraInfo', params: { requestId: 'r1' } });
  assert.equal(log.apply(received('r1')), undefined);
  assert.equal(log.apply(finished('r1')), 'r1');
  log.attachBody('r1', { body: Buffer.from(DETAIL_BODY).toString('base64'), base64Encoded: true });

  assert.deepEqual(log.list(), [
    {
      requestId: 'r1',
      url: 'http://127.0.0.1:8797/products/p1',
      method: 'GET',
      startedAt: 1796741559082,
      startedTimestamp: 1796741559082,
      endedTimestamp: 1796741559089,
      status: 200,
      mimeType: 'application/json',
      requestHeaders: undefined,
      responseHeaders: { 'Content-Type': 'application/json' },
      requestBody: undefined,
      responseBody: DETAIL_BODY,
    },
  ]);
});

test('the duration clock is the monotonic timestamp, and the shown time is wallTime', () => {
  const log = new NetworkRequestLog(keep);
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
  const [request] = log.list();
  assert.equal(request?.startedAt, 1796741559082);
  assert.equal((request?.endedTimestamp ?? 0) - (request?.startedTimestamp ?? 0), 15);
});

test('redaction covers the URL, header values, and bodies before the log keeps them', () => {
  const log = new NetworkRequestLog((text) => text.replaceAll(/tok-\w+/g, '[REDACTED]'));
  log.apply(
    sent('r1', 'http://api.test/session?token=tok-abc', 1, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-abc' },
      postData: '{"refresh":"tok-def"}',
    }),
  );
  log.apply({
    method: 'Network.responseReceived',
    params: {
      requestId: 'r1',
      response: { status: 200, mimeType: 'application/json', headers: { 'Set-Cookie': 'tok-ghi' } },
    },
  });
  log.apply(finished('r1', 2));
  log.attachBody('r1', { body: '{"access":"tok-jkl"}', base64Encoded: false });
  assert.doesNotMatch(JSON.stringify(log.list()), /tok-/);
});

test('the log keeps only the newest requests and counts the dropped ones', () => {
  const log = new NetworkRequestLog(keep);
  for (let index = 0; index < NETWORK_CAPTURE_MAX_REQUESTS + 3; index += 1) {
    log.apply(sent(`r${index}`, `http://api.test/${index}`));
  }
  assert.equal(log.dropped, 3);
  assert.equal(log.list().length, NETWORK_CAPTURE_MAX_REQUESTS);
  assert.equal(log.list()[0]?.url, 'http://api.test/3');
});

test('binary bodies are described, long bodies are cut, and failures are kept', () => {
  const log = new NetworkRequestLog(keep);
  log.apply(sent('img', 'http://api.test/photo.png'));
  log.apply(received('img', 200, 'image/png'));
  log.apply(finished('img'));
  log.attachBody('img', { body: Buffer.from([1, 2, 3]).toString('base64'), base64Encoded: true });
  log.apply(sent('big', 'http://api.test/list'));
  log.apply(received('big'));
  log.apply(finished('big'));
  log.attachBody('big', {
    body: 'x'.repeat(NETWORK_CAPTURE_MAX_PAYLOAD_CHARS + 10),
    base64Encoded: false,
  });
  log.apply(sent('down', 'http://api.test/down'));
  log.apply({
    method: 'Network.loadingFailed',
    params: { requestId: 'down', timestamp: 1796741560, errorText: 'net::ERR_FAILED' },
  });

  const [img, big, down] = log.list();
  assert.equal(img?.responseBody, '<image/png body, 3 bytes>');
  assert.equal(
    big?.responseBody?.length,
    NETWORK_CAPTURE_MAX_PAYLOAD_CHARS + '...<truncated>'.length,
  );
  assert.equal(down?.failure, 'net::ERR_FAILED');
});

test('a header value over the cap is cut, and a base64 body without a MIME type is binary', () => {
  const log = new NetworkRequestLog(keep);
  log.apply(sent('r1', 'http://api.test/blob'));
  log.apply({
    method: 'Network.responseReceived',
    params: {
      requestId: 'r1',
      response: {
        status: 200,
        headers: { 'X-Trace': 'a'.repeat(NETWORK_CAPTURE_MAX_PAYLOAD_CHARS + 1) },
      },
    },
  });
  log.apply(finished('r1'));
  log.attachBody('r1', { body: Buffer.from([1, 2]).toString('base64'), base64Encoded: true });
  const [request] = log.list();
  assert.ok(request?.responseHeaders?.['X-Trace']?.endsWith('...<truncated>'));
  assert.equal(request?.responseBody, '<binary body, 2 bytes>');
});

test('a redirect hop replaces the earlier hop of the same request', () => {
  const log = new NetworkRequestLog(keep);
  log.apply(sent('r1', 'http://api.test/old'));
  log.apply(sent('r1', 'http://api.test/new'));
  assert.deepEqual(
    log.list().map((request) => request.url),
    ['http://api.test/new'],
  );
});
