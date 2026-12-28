import { expect, test } from 'vitest';
import { redactHarEntry } from './har-redaction.ts';

const MAX_TEXT_CHARS = 1_000;
const WHOLE_REQUEST = { truncated: false, base64: false };
const WHOLE_RESPONSE = { truncated: false };
const SECRET = 'hunter2-do-not-show';

function harEntry() {
  return {
    startedDateTime: '2026-12-14T09:00:00.000Z',
    time: 12.5,
    request: {
      method: 'POST',
      url: `https://user:${SECRET}@api.example.com:8443/login?code=${SECRET}#top`,
      httpVersion: 'HTTP/2',
      cookies: [{ name: 'sid', value: SECRET }],
      headers: [
        { name: 'Accept', value: 'application/json; charset=utf-8' },
        { name: 'Authorization', value: `Bearer ${SECRET}` },
        { name: 'X-Api-Key', value: SECRET },
      ],
      queryString: [{ name: 'code', value: SECRET }],
      postData: {
        mimeType: 'application/json',
        text: JSON.stringify({ user: 'ada', password: SECRET }),
      },
      headersSize: -1,
      bodySize: 50,
    },
    response: {
      status: 302,
      statusText: 'Found',
      httpVersion: 'HTTP/2',
      cookies: [{ name: 'sid', value: SECRET, httpOnly: true }],
      headers: [{ name: 'Set-Cookie', value: `sid=${SECRET}; HttpOnly` }],
      redirectURL: `https://api.example.com/next?session=${SECRET}`,
      content: {
        size: 60,
        mimeType: 'application/json',
        text: JSON.stringify({ id: 7, access_token: SECRET }),
      },
      headersSize: -1,
      bodySize: 60,
    },
    cache: {},
    timings: { send: 1, wait: 10, receive: 1.5 },
    serverIPAddress: '2606:4700::1111',
    _provider: {
      tunnelId: 'tunnel-1',
      error: `dial failed for token=${SECRET}`,
      responseTrailers: [
        { name: 'grpc-status', value: '0' },
        { name: 'x-session-id', value: SECRET },
      ],
      responseCookieSameSite: [{ index: 0, value: 'Lax' }],
    },
  };
}

test('a HAR entry keeps its shape and its facts without any credential', () => {
  const entry = harEntry();
  const original = structuredClone(entry);

  const redacted = redactHarEntry(
    entry,
    { request: WHOLE_REQUEST, response: WHOLE_RESPONSE },
    MAX_TEXT_CHARS,
  );

  expect(JSON.stringify(redacted)).not.toContain(SECRET);
  expect(redacted).toEqual({
    ...original,
    request: {
      ...original.request,
      url: 'https://REDACTED:REDACTED@api.example.com:8443/login?REDACTED',
      cookies: [],
      headers: [
        { name: 'Accept', value: 'application/json; charset=utf-8' },
        { name: 'Authorization', value: '[REDACTED]' },
        { name: 'X-Api-Key', value: '[REDACTED]' },
      ],
      queryString: [],
      postData: { mimeType: 'application/json', text: '{"user":"ada","password":"[REDACTED]"}' },
    },
    response: {
      ...original.response,
      cookies: [],
      headers: [{ name: 'Set-Cookie', value: '[REDACTED]' }],
      redirectURL: 'https://api.example.com/next?REDACTED',
      content: {
        size: 60,
        mimeType: 'application/json',
        text: '{"id":7,"access_token":"[REDACTED]"}',
      },
    },
    _provider: {
      tunnelId: 'tunnel-1',
      error: 'dial failed for token=[REDACTED]',
      responseTrailers: [
        { name: 'grpc-status', value: '0' },
        { name: 'x-session-id', value: '[REDACTED]' },
      ],
      responseCookieSameSite: [],
    },
  });
  expect(entry).toEqual(original);
});

test('the parsed copy of a form is left out, whatever its fields are called', () => {
  const entry = harEntry();
  const form = {
    ...entry,
    request: {
      ...entry.request,
      postData: {
        mimeType: 'application/x-www-form-urlencoded',
        params: [
          { name: 'user[key]', value: SECRET },
          { name: 'api%20key', value: SECRET },
        ],
      },
    },
  };

  const redacted = redactHarEntry(
    form,
    { request: WHOLE_REQUEST, response: WHOLE_RESPONSE },
    MAX_TEXT_CHARS,
  );

  expect(redacted.request.postData).toEqual({
    mimeType: 'application/x-www-form-urlencoded',
    params: [],
  });
});

test('a base64 body is replaced by its size', () => {
  const entry = harEntry();
  const text = Buffer.from(`password=${SECRET}`).toString('base64');
  const encoded = {
    ...entry,
    request: { ...entry.request, postData: { mimeType: 'application/octet-stream', text } },
    response: {
      ...entry.response,
      content: { size: 9, mimeType: 'image/png', text, encoding: 'base64' },
    },
  };

  const redacted = redactHarEntry(
    encoded,
    { request: { truncated: false, base64: true }, response: WHOLE_RESPONSE },
    MAX_TEXT_CHARS,
  );

  const shown = `[base64 body, ${text.length} chars]`;
  expect(redacted.request.postData).toEqual({ mimeType: 'application/octet-stream', text: shown });
  expect(redacted.response.content).toEqual({ size: 9, mimeType: 'image/png', text: shown });
});

test.each([
  { truncated: true, shown: 'next [REDACTED]' },
  { truncated: false, shown: `next ${'a'.repeat(20)}.${'b'.repeat(8)}` },
])('a token the capture limit cuts is hidden: truncated $truncated', ({ truncated, shown }) => {
  const entry = harEntry();
  entry.response.content.text = `next ${'a'.repeat(20)}.${'b'.repeat(8)}`;

  const redacted = redactHarEntry(
    entry,
    { request: WHOLE_REQUEST, response: { truncated } },
    MAX_TEXT_CHARS,
  );

  expect(redacted.response.content.text).toBe(shown);
});

test('a decoded body longer than the limit is cut and marked', () => {
  const entry = harEntry();
  entry.response.content.text = 'x'.repeat(MAX_TEXT_CHARS * 2);

  const redacted = redactHarEntry(
    entry,
    { request: WHOLE_REQUEST, response: WHOLE_RESPONSE },
    MAX_TEXT_CHARS,
  );

  expect(redacted.response.content.text).toBe(`${'x'.repeat(MAX_TEXT_CHARS)}...<truncated>`);
});

test('a request that got no response keeps an entry without content', () => {
  const whole = harEntry();
  const entry = { ...whole, response: { status: 0, redirectURL: '', content: undefined } };

  const redacted = redactHarEntry(
    entry,
    { request: WHOLE_REQUEST, response: WHOLE_RESPONSE },
    MAX_TEXT_CHARS,
  );

  expect(redacted.response).toEqual({ status: 0, redirectURL: '' });
});
