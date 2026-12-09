import { expect, test } from 'vitest';
import type { NetworkProviderEntry } from '@agent-device/contracts/network-runtime';
import { projectNetworkProviderEntry, redactNetworkLogText } from './network-redaction.ts';

const MAX_PAYLOAD_CHARS = 64;
/** Longer than any bound a key pattern could put on a quoted key. */
const LONG_KEY_PAD = 'k'.repeat(200);

test.each([
  [
    'a query assignment',
    'GET /login?password=hunter2&page=1',
    'GET /login?password=[REDACTED]&page=1',
  ],
  ['a JSON secret field', '{"token":"abc123","name":"ok"}', '{"token":"[REDACTED]","name":"ok"}'],
  ['a bearer token', 'auth Bearer abc.def', 'auth Bearer [REDACTED]'],
  [
    'a JWT',
    'jwt eyJhbGciOiJIUzI1NiJ9xx.eyJzdWIiOiIxMjM0NTY3ODkw.SflKxwRJSMeKKF2QT4fwpM',
    'jwt [REDACTED]',
  ],
  [
    'a secret URL parameter',
    'see https://api.example.test/v1?api_key=k1&q=x',
    'see https://api.example.test/v1?api_key=[REDACTED]&q=x',
  ],
  ['URL credentials', 'https://user:pass@example.test/', 'https://REDACTED:REDACTED@example.test/'],
  [
    'text with no credential',
    'GET https://example.test/items?q=1',
    'GET https://example.test/items?q=1',
  ],
])('redacts %s', (_name, text, expected) => {
  expect(redactNetworkLogText(text)).toBe(expected);
});

const entry: NetworkProviderEntry = {
  timestamp: '2026-12-08T10:00:00.000Z',
  method: 'POST',
  url: 'https://api.example.test/login?token=t1&q=1',
  status: 200,
  durationMs: 12,
  requestHeaders: { Authorization: 'Bearer abc', 'Content-Type': 'application/json' },
  responseHeaders: { 'Set-Cookie': 'sid=1', 'X-Trace': 'Bearer trace-secret' },
  requestBody: '{"user":"ada","password":"hunter2"}',
  responseBody: 'x'.repeat(MAX_PAYLOAD_CHARS + 1),
  metadata: { error: 'dial https://api.example.test/?secret=s1 failed' },
};

test('a summary projection keeps the request identity and drops headers and bodies', () => {
  expect(
    projectNetworkProviderEntry(entry, { include: 'summary', maxPayloadChars: MAX_PAYLOAD_CHARS }),
  ).toEqual({
    timestamp: entry.timestamp,
    method: 'POST',
    url: 'https://api.example.test/login?token=[REDACTED]&q=1',
    status: 200,
    durationMs: 12,
    metadata: { error: 'dial https://api.example.test/?secret=[REDACTED] failed' },
  });
});

test('a headers projection redacts secret header names and secret header values', () => {
  const projected = projectNetworkProviderEntry(entry, {
    include: 'headers',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  });
  expect(projected.requestHeaders).toEqual({
    Authorization: '[REDACTED]',
    'Content-Type': 'application/json',
  });
  expect(projected.responseHeaders).toEqual({
    'Set-Cookie': '[REDACTED]',
    'X-Trace': 'Bearer [REDACTED]',
  });
  expect(projected).not.toHaveProperty('requestBody');
  expect(projected).not.toHaveProperty('responseBody');
});

test('a body projection redacts JSON secret fields and caps each payload', () => {
  const projected = projectNetworkProviderEntry(entry, {
    include: 'body',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  });
  expect(projected.requestBody).toBe('{"user":"ada","password":"[REDACTED]"}');
  expect(projected.responseBody).toBe(`${'x'.repeat(MAX_PAYLOAD_CHARS)}...<truncated>`);
  expect(projected).not.toHaveProperty('requestHeaders');
});

test('an all projection carries headers and bodies', () => {
  const projected = projectNetworkProviderEntry(entry, {
    include: 'all',
    maxPayloadChars: MAX_PAYLOAD_CHARS,
  });
  expect(projected).toMatchObject({
    requestHeaders: { Authorization: '[REDACTED]' },
    responseHeaders: { 'Set-Cookie': '[REDACTED]' },
    requestBody: '{"user":"ada","password":"[REDACTED]"}',
    responseBody: `${'x'.repeat(MAX_PAYLOAD_CHARS)}...<truncated>`,
  });
});

test.each([
  [
    'a non-Bearer authorization scheme',
    'Authorization: Basic dXNlcjpwYXNz',
    'Authorization: [REDACTED]',
  ],
  ['a camel-case JSON key', '{"accessToken":"s1","x":"', '{"accessToken":"[REDACTED]","x":"'],
  [
    'a JSON body cut mid-string',
    '{"access_token":"s1","pad":"xxx',
    '{"access_token":"[REDACTED]","pad":"xxx',
  ],
  [
    'an escaped quote in a JSON value',
    String.raw`{"password":"ab\"cd","x":`,
    '{"password":"[REDACTED]","x":',
  ],
  ['a bare JSON secret value', '{"pin_token": 12345, "n": 1', '{"pin_token": [REDACTED], "n": 1'],
  ['a private key assignment', 'private_key=k1 rest', 'private_key=[REDACTED] rest'],
  [
    'an API key query parameter',
    'https://maps.example.test/?key=k1&q=x',
    'https://maps.example.test/?key=[REDACTED]&q=x',
  ],
  [
    'a signed URL signature',
    'https://bucket.example.test/o?X-Amz-Signature=abc&sig=def',
    'https://bucket.example.test/o?X-Amz-Signature=[REDACTED]&sig=[REDACTED]',
  ],
  [
    'websocket user info',
    'wss://user:pass@example.test/socket',
    'wss://REDACTED:REDACTED@example.test/socket',
  ],
  [
    'a quoted key longer than the key bound, secret word last',
    `{"${LONG_KEY_PAD}_password":"S3CRET","n":`,
    `{"${LONG_KEY_PAD}_password":"[REDACTED]","n":`,
  ],
  [
    'a quoted key longer than the key bound, secret word first',
    `{'password_${LONG_KEY_PAD}': 'S3CRET', 'n':`,
    `{'password_${LONG_KEY_PAD}': '[REDACTED]', 'n':`,
  ],
  [
    'a JSON key spelled with a unicode escape',
    String.raw`{"pass\u0077ord":"S3CRET","x":`,
    String.raw`{"pass\u0077ord":"[REDACTED]","x":`,
  ],
  [
    'a JSON key holding an escaped quote',
    String.raw`{"x\"token":"S3CRET","x":`,
    String.raw`{"x\"token":"[REDACTED]","x":`,
  ],
])('redacts %s in text that does not parse as JSON', (_name, text, expected) => {
  expect(redactNetworkLogText(text)).toBe(expected);
});

test.each([
  ['a byte order mark before JSON', '\uFEFF{"access_token":"s1"}', '{"access_token":"[REDACTED]"}'],
  [
    'nested secret keys the kernel also names',
    '{"auth":{"privateKey":"k","accessKey":"a","n":1}}',
    '{"auth":{"privateKey":"[REDACTED]","accessKey":"[REDACTED]","n":1}}',
  ],
])('a body projection redacts %s', (_name, body, expected) => {
  expect(
    projectNetworkProviderEntry(
      { requestBody: body },
      { include: 'body', maxPayloadChars: MAX_PAYLOAD_CHARS * 4 },
    ).requestBody,
  ).toBe(expected);
});

test('a header whose name is a secret word the kernel also names is redacted', () => {
  expect(
    projectNetworkProviderEntry(
      { requestHeaders: { 'X-Access-Key': 'a1', 'X-Private-Key': 'p1' } },
      { include: 'headers', maxPayloadChars: MAX_PAYLOAD_CHARS },
    ).requestHeaders,
  ).toEqual({ 'X-Access-Key': '[REDACTED]', 'X-Private-Key': '[REDACTED]' });
});

const ADVERSARIAL_PAYLOAD_CHARS = 64 * 1024;
const ADVERSARIAL_BUDGET_MS = 1_000;
/** The largest payload cap the daemon accepts for `network dump`. */
const LARGEST_PAYLOAD_CHARS = 16_384;
/** Enough hostile entries that a quadratic key read overruns the budget. */
const HOSTILE_ENTRIES = 4;
/** The longest payload the projection parses as JSON; a longer one is redacted as text. */
const MAX_PARSED_PAYLOAD_CHARS = 256 * 1024;

test(
  'redaction cost stays linear on a 64 KiB run of word boundaries',
  () => {
    // A run of `a-` puts a word boundary between every pair of characters; a pattern that restarts at each
    // boundary spends seconds here.
    const hostile = 'a-'.repeat(ADVERSARIAL_PAYLOAD_CHARS / 2);
    const projected = projectNetworkProviderEntry(
      {
        url: `https://api.example.test/?q=${hostile}`,
        requestHeaders: { 'X-Debug': hostile },
        requestBody: hostile,
        responseBody: `{"note":"${hostile}"}`,
      },
      { include: 'all', maxPayloadChars: MAX_PAYLOAD_CHARS },
    );
    expect(projected.requestBody).toBe(`${hostile.slice(0, MAX_PAYLOAD_CHARS)}...<truncated>`);
    expect(redactNetworkLogText(hostile)).toBe(hostile);
  },
  ADVERSARIAL_BUDGET_MS,
);

test('a payload cut by the cap still redacts a secret that straddles the cut', () => {
  const body = `${'x'.repeat(MAX_PAYLOAD_CHARS - 10)} password=hunter2-long-secret`;
  expect(
    projectNetworkProviderEntry(
      { requestBody: body },
      { include: 'body', maxPayloadChars: MAX_PAYLOAD_CHARS },
    ).requestBody,
  ).toBe(`${'x'.repeat(MAX_PAYLOAD_CHARS - 10)} password=...<truncated>`);
});

test.each([
  [
    'a GraphQL argument',
    'mutation { login(password: "S3CRET") }',
    'mutation { login(password: "[REDACTED]") }',
  ],
  ['a YAML value', 'password: "S3CRET"\nuser: ada', 'password: "[REDACTED]"\nuser: ada'],
  ['a TOML value', "api_key = 'S3CRET'", "api_key = '[REDACTED]'"],
  ['a quoted authorization value', 'Authorization: "Basic S3CRET"', 'Authorization: [REDACTED]'],
  [
    'a Digest authorization value',
    'Authorization: Digest username="u", response="S3CRET"\nnext: 1',
    'Authorization: [REDACTED]\nnext: 1',
  ],
  ['a Python repr key', "{'password': 'S3CRET', 'n': 1}", "{'password': '[REDACTED]', 'n': 1}"],
  ['a suffixed key', 'x_api_key=S3CRET rest', 'x_api_key=[REDACTED] rest'],
])('redacts a quoted value after %s', (_name, text, expected) => {
  expect(redactNetworkLogText(text)).toBe(expected);
});

const DUMP_ENTRIES = 200;

test(
  'a full dump of secret-word runs stays within the budget',
  () => {
    // A run of one secret word restarts any pattern that looks for the word anywhere inside a key.
    const run = 'token'.repeat(512);
    for (let index = 0; index < DUMP_ENTRIES; index += 1) {
      projectNetworkProviderEntry(
        {
          url: `https://api.example.test/?q=${run}`,
          requestHeaders: { 'X-A': run, 'X-B': run, 'X-C': run, 'X-D': run },
          requestBody: run,
          responseBody: JSON.stringify({ a: run, b: run }),
        },
        { include: 'all', maxPayloadChars: MAX_PAYLOAD_CHARS * 32 },
      );
    }
  },
  ADVERSARIAL_BUDGET_MS,
);

test('JSON nested past the depth bound is cut rather than failing the dump', () => {
  const depth = 10_000;
  const body = `${'['.repeat(depth)}${']'.repeat(depth)}`;
  const projected = projectNetworkProviderEntry(
    { requestBody: body },
    { include: 'body', maxPayloadChars: body.length },
  );
  expect(projected.requestBody).toContain('...<truncated>');
});

test('a body past the cap is still redacted field by field', () => {
  const body = `{"password":"S3CRET","pad":"${'x'.repeat(MAX_PAYLOAD_CHARS * 2)}"}`;
  expect(
    projectNetworkProviderEntry(
      { requestBody: body },
      { include: 'body', maxPayloadChars: MAX_PAYLOAD_CHARS },
    ).requestBody,
  ).toBe(
    `${`{"password":"[REDACTED]","pad":"${'x'.repeat(MAX_PAYLOAD_CHARS)}`.slice(0, MAX_PAYLOAD_CHARS)}...<truncated>`,
  );
});

/** Longer than the cap and its redaction margin together, so the body cannot be read from its head alone. */
const LONG_PAD = 'x'.repeat(MAX_PAYLOAD_CHARS * 32);
const projectBody = (requestBody: string) =>
  projectNetworkProviderEntry(
    { requestBody },
    { include: 'body', maxPayloadChars: MAX_PAYLOAD_CHARS },
  ).requestBody;
const cutBody = (shown: string) => `${shown.slice(0, MAX_PAYLOAD_CHARS)}...<truncated>`;

test.each([
  [
    'an object',
    JSON.stringify({ tokens: { access: 'S3CRET_A', refresh: 'S3CRET_R' }, pad: LONG_PAD }),
    `{"tokens":"[REDACTED]","pad":"${LONG_PAD}`,
  ],
  [
    'an array',
    JSON.stringify({ apiKeys: ['S3CRET_A', 'S3CRET_R'], pad: LONG_PAD }),
    `{"apiKeys":"[REDACTED]","pad":"${LONG_PAD}`,
  ],
  [
    'an escaped key',
    String.raw`{"pass\u0077ord":"S3CRET","pad":"${LONG_PAD}"}`,
    `{"password":"[REDACTED]","pad":"${LONG_PAD}`,
  ],
])(
  'a JSON body past the cap hides the whole value of a secret key holding %s',
  (_name, body, shown) => {
    expect(projectBody(body)).toBe(cutBody(shown));
  },
);

test.each([
  [
    'a cut JSON object',
    '{"tokens":{"access":"S3CRET","note":"a}b"},"user":"ada"',
    '{"tokens":[REDACTED],"user":"ada"',
  ],
  ['an unclosed JSON array', '{"apiKeys":["S3CRET","S3CRET2"', '{"apiKeys":[REDACTED]'],
  [
    'a Python repr object',
    "{'token': {'value': 'S3CRET'}, 'n': 1}",
    "{'token': [REDACTED], 'n': 1}",
  ],
  ['an assigned object', 'token={"value":"S3CRET"} next=1', 'token=[REDACTED] next=1'],
  [
    'a bare value that runs past its bracket',
    'password={x}S3CRET next=1',
    'password=[REDACTED] next=1',
  ],
  ['a mismatched closing bracket', 'password={x] hunter2', 'password=[REDACTED]'],
  ['a JSON value closed by the wrong bracket', '{"token":["a"} S3CRET', '{"token":[REDACTED]'],
])('redacts the whole bracketed value after %s', (_name, text, expected) => {
  expect(redactNetworkLogText(text)).toBe(expected);
});

test(
  'a full dump of long JSON bodies with many strings stays within the budget',
  () => {
    // Every string of a parsed body is redacted on its own; only those the cap can show are worth the work.
    const body = JSON.stringify(Array.from({ length: 6_000 }, () => 'token=1 a-a-a'));
    for (let index = 0; index < DUMP_ENTRIES; index += 1) {
      const projected = projectNetworkProviderEntry(
        { requestBody: body, responseBody: body },
        { include: 'body', maxPayloadChars: MAX_PAYLOAD_CHARS },
      );
      expect(projected.requestBody).toBe(cutBody(`[${'"token=[REDACTED] a-a-a",'.repeat(4)}`));
    }
  },
  ADVERSARIAL_BUDGET_MS,
);

const JWT = 'aaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbb.cccccccccccccccc';

test.each([
  [
    'a JWT',
    JSON.stringify({ sessions: { [JWT]: true } }),
    cutBody('{"sessions":{"[REDACTED]":true}}'),
  ],
  ['a bearer token', JSON.stringify({ 'Bearer S3CRET': 1 }), '{"Bearer [REDACTED]":1}'],
])('a JSON key holding %s is redacted', (_name, body, expected) => {
  expect(projectBody(body)).toBe(expected);
});

test('metadata keeps every field, each cut to the cap', () => {
  const error = 'e'.repeat(MAX_PAYLOAD_CHARS * 4);
  expect(
    projectNetworkProviderEntry(
      { metadata: { error, code: 'dial_failed', host: 'api.example.test' } },
      { include: 'summary', maxPayloadChars: MAX_PAYLOAD_CHARS },
    ).metadata,
  ).toEqual({ error: cutBody(error), code: 'dial_failed', host: 'api.example.test' });
});

test('a JSON body too long to parse still hides the value of an escaped secret key', () => {
  const pad = 'x'.repeat(MAX_PARSED_PAYLOAD_CHARS);
  expect(projectBody(String.raw`{"pass\u0077ord":"S3CRET","pad":"${pad}"}`)).toBe(
    cutBody(String.raw`{"pass\u0077ord":"[REDACTED]","pad":"${pad}`),
  );
});

test(
  'redaction cost stays linear on quoted keys of every length at the largest cap',
  () => {
    // Every escaped quote could start a key that runs to the end of the text; reading each one to its end
    // would be quadratic in the cap.
    const escapedQuotes = `"${String.raw`\"`.repeat(LARGEST_PAYLOAD_CHARS / 2)}`;
    const escapedKeyEnds = `"${String.raw`\":`.repeat(LARGEST_PAYLOAD_CHARS / 3)}`;
    const longKeys = `{${`"${'k'.repeat(LARGEST_PAYLOAD_CHARS / 8)}":1,`.repeat(8)}`;
    for (let index = 0; index < HOSTILE_ENTRIES; index += 1) {
      for (const body of [escapedQuotes, escapedKeyEnds, longKeys]) {
        projectNetworkProviderEntry(
          { requestBody: body, responseBody: body },
          { include: 'body', maxPayloadChars: LARGEST_PAYLOAD_CHARS },
        );
      }
    }
  },
  ADVERSARIAL_BUDGET_MS,
);
