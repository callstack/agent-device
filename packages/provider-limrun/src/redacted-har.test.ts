import { expect, test } from 'vitest';
import { harEntry } from './network-dump.fixtures.ts';
import { redactedHarEntry } from './redacted-har.ts';

const SECRET = 'hunter2';
const STARTED = '2026-12-08T10:00:01.000Z';

test('a complete entry keeps its time and shape, and shows only what network dump shows', () => {
  const secretField = [{ name: 'session', value: SECRET }];
  const entry = harEntry(1, {
    startedDateTime: STARTED,
    time: 30,
    pageref: SECRET,
    serverIPAddress: SECRET,
    connection: SECRET,
    comment: SECRET,
    cache: { comment: SECRET },
    timings: {
      blocked: 1,
      dns: 2,
      connect: 3,
      ssl: 4,
      send: 5,
      wait: 6,
      receive: 9,
      comment: SECRET,
    },
    request: {
      method: 'POST',
      url: `https://ada:${SECRET}@api.example.test/login?session=${SECRET}`,
      httpVersion: SECRET,
      cookies: secretField,
      headers: [
        { name: 'Authorization', value: `Bearer ${SECRET}` },
        { name: 'Cookie', value: `session=${SECRET}` },
        { name: 'content-type', value: 'application/json' },
      ],
      queryString: secretField,
      postData: { mimeType: SECRET, text: `{"user":"ada","password":"${SECRET}"}` },
      headersSize: -1,
      bodySize: 40,
    },
    response: {
      status: 200,
      statusText: SECRET,
      httpVersion: SECRET,
      cookies: secretField,
      headers: [
        { name: 'Set-Cookie', value: `session=${SECRET}` },
        { name: 'Content-Type', value: 'application/x-www-form-urlencoded' },
      ],
      content: { size: 27, mimeType: SECRET, text: `user=ada&password=${SECRET}`, comment: SECRET },
      redirectURL: `/next?session=${SECRET}`,
      headersSize: -1,
      bodySize: 27,
    },
    _limrun: {
      tunnelId: SECRET,
      requestBodyTruncated: false,
      responseBodyTruncated: true,
      responseTrailers: secretField,
    },
  });
  const later = {
    ...entry,
    _addedLater: SECRET,
    request: { ...entry.request, addedLater: SECRET },
  };

  expect(redactedHarEntry(later, 1_000)).toEqual({
    startedDateTime: STARTED,
    time: 30,
    request: {
      method: 'POST',
      url: 'https://REDACTED:REDACTED@api.example.test/login?REDACTED',
      httpVersion: 'unknown',
      cookies: [],
      headers: [
        { name: 'Authorization', value: '[REDACTED]' },
        { name: 'Cookie', value: '[REDACTED]' },
        { name: 'content-type', value: 'application/json' },
      ],
      queryString: [],
      postData: { mimeType: 'application/json', text: '{"user":"ada","password":"[REDACTED]"}' },
      headersSize: -1,
      bodySize: -1,
    },
    response: {
      status: 200,
      statusText: '',
      httpVersion: 'unknown',
      cookies: [],
      headers: [
        { name: 'Set-Cookie', value: '[REDACTED]' },
        { name: 'Content-Type', value: 'application/x-www-form-urlencoded' },
      ],
      content: {
        size: 27,
        mimeType: 'application/x-www-form-urlencoded',
        text: 'user=ada&password=[REDACTED]',
      },
      redirectURL: '',
      headersSize: -1,
      bodySize: -1,
    },
    cache: {},
    timings: { blocked: 1, dns: 2, connect: 3, ssl: 4, send: 5, wait: 6, receive: 9 },
    _limrun: { responseBodyTruncated: true },
  });
});
