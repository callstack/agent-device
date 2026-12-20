import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  parseEmbeddedNetworkJson,
  parseNetworkStatusCode,
  parseNetworkTimestamp,
  readNetworkBody,
  readNetworkHeaders,
  readNetworkJsonNumber,
  readNetworkJsonString,
} from './network-traffic-value.ts';

test('decodes embedded network fields without widening parsed JSON', () => {
  const line =
    'prefix {"method":"POST","statusCode":"201","headers":{"x-id":"abc"},"requestBody":{"ok":true}}';
  const decoded = parseEmbeddedNetworkJson(line);

  assert.equal(readNetworkJsonString(decoded, ['method']), 'POST');
  assert.equal(readNetworkJsonNumber(decoded, ['statusCode']), 201);
  const headers = readNetworkHeaders(line, decoded);
  assert.equal(headers?.text, '{"x-id":"abc"}');
  assert.deepEqual(headers?.selected, { 'x-id': 'abc' });
  const body = readNetworkBody(line, decoded, ['requestBody']);
  assert.equal(body?.text, '{"ok":true}');
  assert.deepEqual(body?.selected, { ok: true });
  assert.equal(parseNetworkStatusCode('response code: 204'), 204);
  assert.equal(parseNetworkTimestamp('2026-04-02T08:14:44Z GET'), '2026-04-02T08:14:44Z');
});

// The header selection keeps the exact null precedence: a trailing null is a held value and
// stringifies as 'null', a leading null falls through to the next key, and a null with nothing
// after it selects nothing, leaving the inline match to answer.
test('the header reader keeps the exact null precedence', () => {
  const trailing = parseEmbeddedNetworkJson('{"responseHeaders":null}');
  assert.equal(readNetworkHeaders('', trailing)?.text, 'null');
  assert.equal(readNetworkHeaders('', trailing)?.selected, null);

  const leading = parseEmbeddedNetworkJson('{"headers":null,"requestHeaders":{"a":"b"}}');
  assert.equal(readNetworkHeaders('', leading)?.text, '{"a":"b"}');

  const lone = parseEmbeddedNetworkJson('{"headers":null}');
  assert.equal(readNetworkHeaders('headers: {"x":"y"}', lone)?.text, '{"x":"y"}');
});

test('treats malformed embedded JSON as absent', () => {
  assert.equal(parseEmbeddedNetworkJson('prefix {bad json}'), null);
});
