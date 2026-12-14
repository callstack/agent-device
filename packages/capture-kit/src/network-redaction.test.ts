import { expect, test } from 'vitest';
import type { NetworkProviderEntry } from '@agent-device/contracts/network-runtime';
import {
  foldNetworkHeaders,
  projectNetworkProviderEntry,
  redactNetworkLogText,
} from './network-redaction.ts';

const MAX_PAYLOAD_CHARS = 64;
/** Longer than any bound a key pattern could put on a quoted key. */
const LONG_KEY_PAD = 'k'.repeat(200);

test.each([
  ['a query assignment', 'GET /login?password=hunter2&page=1', 'GET /login?REDACTED'],
  ['a JSON secret field', '{"token":"abc123","name":"ok"}', '{"token":[REDACTED]'],
  ['a bearer token', 'auth Bearer abc.def', 'auth Bearer [REDACTED]'],
  [
    'a JWT',
    'jwt eyJhbGciOiJIUzI1NiJ9xx.eyJzdWIiOiIxMjM0NTY3ODkw.SflKxwRJSMeKKF2QT4fwpM',
    'jwt [REDACTED]',
  ],
  [
    'a secret URL parameter',
    'see https://api.example.test/v1?api_key=k1&q=x',
    'see https://api.example.test/v1?REDACTED',
  ],
  ['URL credentials', 'https://user:pass@example.test/', 'https://REDACTED:REDACTED@example.test/'],
  ['a URL with nothing hidden', 'GET https://example.test/items', 'GET https://example.test/items'],
  [
    'a GraphQL argument',
    'mutation { login(password: "S3CRET") }',
    'mutation { login(password: [REDACTED]',
  ],
  ['a YAML value', 'password: "S3CRET"\nuser: ada', 'password: [REDACTED]'],
  ['a TOML value', "api_key = 'S3CRET'", 'api_key = [REDACTED]'],
  ['a quoted authorization value', 'Authorization: "Basic S3CRET"', 'Authorization: [REDACTED]'],
  [
    'a Digest authorization value',
    'Authorization: Digest username="u", response="S3CRET"\nnext: 1',
    'Authorization: [REDACTED]\nnext: 1',
  ],
  ['a Python repr key', "{'password': 'S3CRET', 'n': 1}", "{'password': [REDACTED]"],
  ['a suffixed key', 'x_api_key=S3CRET rest', 'x_api_key=[REDACTED]'],
  [
    'a cut JSON object',
    '{"tokens":{"access":"S3CRET","note":"a}b"},"user":"ada"',
    '{"tokens":[REDACTED]',
  ],
  ['an unclosed JSON array', '{"apiKeys":["S3CRET","S3CRET2"', '{"apiKeys":[REDACTED]'],
  ['a Python repr object', "{'token': {'value': 'S3CRET'}, 'n': 1}", "{'token': [REDACTED]"],
  ['an assigned object', 'token={"value":"S3CRET"} next=1', 'token=[REDACTED]'],
  ['a bare value that runs past its bracket', 'password={x}S3CRET next=1', 'password=[REDACTED]'],
  ['a mismatched closing bracket', 'password={x] hunter2', 'password=[REDACTED]'],
  ['a JSON value closed by the wrong bracket', '{"token":["a"} S3CRET', '{"token":[REDACTED]'],
  ['an adc_ token in a body', 'refresh with adc_refresh_A1b2C3 now', 'refresh with [REDACTED] now'],
  ['an adc_ token in a URL path', 'GET /v1/adc_live_A1b2C3/items', 'GET /v1/[REDACTED]/items'],
  ['an adc_ token in text', 'agent adc_agent_A1b2C3 was refused', 'agent [REDACTED] was refused'],
  ['an adc_ token for the CLI', 'cli=adc_cli_A1b2C3', 'cli=[REDACTED]'],
  ['a bearer token in a body', 'retry Bearer abc+def/ghi== now', 'retry Bearer [REDACTED] now'],
  [
    'a bearer token in a query',
    'GET https://api.example.test/x?auth=Bearer S3CRET ok',
    'GET https://api.example.test/x?REDACTED ok',
  ],
  ['a bearer token in an error', 'refused "Bearer abc/def+ghi="', 'refused "Bearer [REDACTED]'],
  ['a Basic authorization value', 'Authorization: Basic dXNlcjpwYXNz', 'Authorization: [REDACTED]'],
  ['a camel-case JSON key', '{"accessToken":"s1","x":"', '{"accessToken":[REDACTED]'],
  ['a JSON body cut mid-string', '{"access_token":"s1","pad":"xxx', '{"access_token":[REDACTED]'],
  ['an escaped quote in a value', String.raw`{"password":"ab\"cd","x":`, '{"password":[REDACTED]'],
  ['a bare JSON secret value', '{"pin_token": 12345, "n": 1', '{"pin_token": [REDACTED]'],
  ['a private key assignment', 'private_key=k1 rest', 'private_key=[REDACTED]'],
  ['an API key', 'https://maps.example.test/?key=k1&q=x', 'https://maps.example.test/?REDACTED'],
  [
    'a signed URL signature',
    'https://bucket.example.test/o?X-Amz-Signature=abc&sig=def',
    'https://bucket.example.test/o?REDACTED',
  ],
  [
    'websocket user info',
    'wss://user:pass@example.test/socket',
    'wss://REDACTED:REDACTED@example.test/socket',
  ],
  [
    'a quoted key longer than the key bound, secret word last',
    `{"${LONG_KEY_PAD}_password":"S3CRET","n":`,
    `{"${LONG_KEY_PAD}_password":[REDACTED]`,
  ],
  [
    'a quoted key longer than the key bound, secret word first',
    `{'password_${LONG_KEY_PAD}': 'S3CRET', 'n':`,
    `{'password_${LONG_KEY_PAD}': [REDACTED]`,
  ],
  [
    'a JSON key spelled with a unicode escape',
    String.raw`{"p\u0061ssword":"S3CRET","x":`,
    String.raw`{"p\u0061ssword":[REDACTED]`,
  ],
  ['a quote in a key', String.raw`{"x\"token":"S3CRET","x":`, String.raw`{"x\"token":[REDACTED]`],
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
    url: 'https://api.example.test/login?REDACTED',
    status: 200,
    durationMs: 12,
    metadata: { error: 'dial https://api.example.test/?REDACTED' },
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

const ADVERSARIAL_PAYLOAD_CHARS = 64 * 1024;
const ADVERSARIAL_BUDGET_MS = 1_000;
/** The largest payload cap the daemon accepts for `network dump`. */
const LARGEST_PAYLOAD_CHARS = 16_384;
/** Enough hostile entries that a quadratic key read overruns the budget. */
const HOSTILE_ENTRIES = 4;
/** The longest payload the projection parses as JSON; a longer one is redacted as text. */
const MAX_PARSED_PAYLOAD_CHARS = 256 * 1024;

test(
  'redaction cost stays linear on a 64 KiB run of word boundaries or backslashes',
  () => {
    // A pattern that restarts at each boundary or backslash spends seconds here.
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
    const slashes = `${'\\'.repeat(ADVERSARIAL_PAYLOAD_CHARS * 2)}"`;
    expect(redactNetworkLogText(slashes)).toBe(slashes);
  },
  ADVERSARIAL_BUDGET_MS,
);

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

/** Longer than the cap and its redaction margin together, so the body cannot be read from its head alone. */
const LONG_PAD = 'x'.repeat(MAX_PAYLOAD_CHARS * 32);
const projectBody = (requestBody: string) =>
  projectNetworkProviderEntry(
    { requestBody },
    { include: 'body', maxPayloadChars: MAX_PAYLOAD_CHARS },
  ).requestBody;
const cutBody = (shown: string) => `${shown.slice(0, MAX_PAYLOAD_CHARS)}...<truncated>`;

test('a payload cut by the cap still redacts a secret that straddles the cut', () => {
  const pad = 'x'.repeat(MAX_PAYLOAD_CHARS - ' password='.length);
  expect(projectBody(`${pad} password=hunter2-long-secret`)).toBe(`${pad} password=...<truncated>`);
});

test.each([
  [
    'a string',
    JSON.stringify({ password: 'S3CRET', pad: LONG_PAD }),
    `{"password":"[REDACTED]","pad":"${LONG_PAD}`,
  ],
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
    String.raw`{"p\u0061ssword":"S3CRET","pad":"${LONG_PAD}"}`,
    `{"password":"[REDACTED]","pad":"${LONG_PAD}`,
  ],
])(
  'a JSON body past the cap hides the whole value of a secret key holding %s',
  (_name, body, shown) => {
    expect(projectBody(body)).toBe(cutBody(shown));
  },
);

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
      expect(projected.requestBody).toBe(cutBody(`[${'"token=[REDACTED]",'.repeat(4)}`));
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

test('a JWT that the cap cuts is hidden in every field', () => {
  const cap = 2048;
  const jwt = `eyJhbGciOiJIUzI1NiJ9.${'p'.repeat(cap / 2)}.${'s'.repeat(40)}`;
  const text = `${'x'.repeat(cap - 200)} ${jwt}`;
  const shown = `${'x'.repeat(cap - 200)} [REDACTED]`;
  expect(
    projectNetworkProviderEntry(
      {
        requestHeaders: { 'X-Debug': text },
        requestBody: text,
        responseBody: `{"note":"${text}`,
        metadata: { error: text },
      },
      { include: 'all', maxPayloadChars: cap },
    ),
  ).toEqual({
    requestHeaders: { 'X-Debug': `${shown}...<truncated>` },
    requestBody: `${shown}...<truncated>`,
    responseBody: `{"note":"${shown}...<truncated>`,
    metadata: { error: `${shown}...<truncated>` },
  });
});

test.each([
  ['{"id":1}\n{"id":2}\n{"password":"S3CRET"}', '{"id":1}\n{"id":2}\n{"password":"[REDACTED]"}'],
  ['{"token":"S3CRET","n":1}\r\n{"status":500}', '{"token":"[REDACTED]","n":1}\r\n{"status":500}'],
  ['{"token":"S3CRET","n":1}{"n":2}', '{"token":"[REDACTED]","n":1}{"n":2}'],
  ['{"token":"S3CRET","n":1} done', '{"token":"[REDACTED]","n":1} done'],
  ['{"n":1}\npassword: S3CRET', '{"n":1}\npassword: [REDACTED]'],
  ['{"n":1}\n{"password":"S3CRET",x}', '{"n":1}\n{"password":[REDACTED]'],
  ['["password"] : S3CRET', '["password"] : [REDACTED]'],
  ['{"password":1}S3CRET', '{"password":[REDACTED]'],
  ['[2026] ERROR db down\nretrying', '[2026] ERROR db down\nretrying'],
])(
  'a body past its first JSON value is read value by value, then as text: %j',
  (body, expected) => {
    expect(projectBody(body)).toBe(expected);
  },
);

test('whitespace after a JSON body too long to parse leaves it JSON', () => {
  const body = `{"password":"S3CRET","user":"ada"}\n${' '.repeat(MAX_PARSED_PAYLOAD_CHARS)}`;
  expect(projectBody(body)).toBe('{"password":"[REDACTED]","user":"ada"}...<truncated>');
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
  expect(projectBody(String.raw`{"p\u0061ssword":"S3CRET","pad":"${pad}"}`)).toBe(
    cutBody(`{"password":"[REDACTED]","pad":"${pad}`),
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

const BEARER_RUNS = ['Bearer ', 'Bearer', "Bearer '", 'Bearer a:', ' ', "'token':", 'token={'];
const URL_RUNS = ['a:/', 'a://', 'a://b@', "a://b'", 'a', '1', '@', "a:/'", 'a:/b?', '://'];
const ESCAPE_RUNS = [String.raw`\"`, String.raw`\\\":`, String.raw`\u005c`, String.raw`\/`, '\\'];
const NAME_RUNS = ['\n', '\n\n:', 'otpOtp', 'https://token:1/', '":', 'a:b="', 'a.token.ab:1 '];
const QUOTE_RUNS = ['u005c', String.raw`\"token\":\"`, "'", "' ", " 'a", "',", "'https://h/"];

test.each([
  ['URL parts', 'https://', URL_RUNS],
  ['bearer schemes', 'Bearer ', BEARER_RUNS],
  ['secret names', '"token', NAME_RUNS],
  ['escapes', '\\', ESCAPE_RUNS],
  ['quotes', '\\', QUOTE_RUNS],
])(
  'redaction cost stays linear on runs of %s at the largest cap',
  (_name, start, parts) => {
    for (const part of parts) {
      const run = `${start}${part.repeat(LARGEST_PAYLOAD_CHARS / part.length)}"`;
      for (let index = 0; index < HOSTILE_ENTRIES; index += 1) redactNetworkLogText(run, true);
    }
  },
  ADVERSARIAL_BUDGET_MS,
);

test.each([
  [
    'an OAuth callback code',
    'Location: https://h.test/callback?code=C0DE&state=s1',
    'Location: https://h.test/callback?REDACTED',
  ],
  [
    'a URL inside a body',
    '{"next":"https://h.test/page?cursor=c1"}',
    '{"next":"https://h.test/page?REDACTED',
  ],
  [
    'a parenthesis in a password',
    'see https://ada:pa)ss@h.test/ ok',
    'see https://REDACTED:REDACTED@h.test/ ok',
  ],
  [
    'an apostrophe in a password',
    "see https://ada:pa'ss@h.test/x ok",
    'see https://REDACTED:REDACTED@h.test/x ok',
  ],
  [
    'an apostrophe and a comma in a password',
    "see https://ada:pa',ss@h.test/x ok",
    'see https://REDACTED:REDACTED@h.test/x ok',
  ],
  [
    'a callback with no authority',
    'Location: com.example.app:/oauth2redirect?code=C0DE&state=s1',
    'Location: com.example.app:/oauth2redirect?REDACTED',
  ],
  ['an OAuth callback', 'Location: myapp://cb?code=C0DE', 'Location: myapp://cb?REDACTED'],
  [
    'custom-scheme user info',
    'dial postgres://ada:S3CRET@h.test/app failed',
    'dial postgres://REDACTED:REDACTED@h.test/app failed',
  ],
  [
    'a scheme after digits',
    'id=-1https://ada:S3CRET@h.test/x',
    'id=-1https://REDACTED:REDACTED@h.test/x',
  ],
  ['an extra slash', 'https:///ada:S3CRET@h.test/x', 'https:///REDACTED:REDACTED@h.test/x'],
  [
    'an apostrophe in the path',
    "https://h.test/ada's/cb?code=C0DE",
    "https://h.test/ada's/cb?REDACTED",
  ],
  [
    'an apostrophe in the query',
    "https://h.test/cb?q=it's&code=C0DE",
    'https://h.test/cb?REDACTED',
  ],
  [
    'an apostrophe and a comma in the query',
    "it's https://h.test/cb?q=a',b&code=C0DE",
    "it's https://h.test/cb?REDACTED",
  ],
  [
    'a doubled scheme',
    'https://https://ada:S3CRET@h.test/cb?code=C0DE',
    'https://https://REDACTED:REDACTED@h.test/cb?REDACTED',
  ],
  [
    'a URL nested in the path of another',
    'a:/proxy/https://ada:S3CRET@h.test/cb?code=C0DE',
    'a:/proxy/https://REDACTED:REDACTED@h.test/cb?REDACTED',
  ],
])('an absolute URL hides its whole query and user info: %s', (_name, text, expected) => {
  expect(redactNetworkLogText(text)).toBe(expected);
});

test('a URL whose authority the cap cuts is hidden, since its user info may lie past the cut', () => {
  const url = `https://${'a'.repeat(MAX_PAYLOAD_CHARS * 16)}:S3CRET@api.example.test/`;
  expect(
    projectNetworkProviderEntry({ url }, { include: 'summary', maxPayloadChars: MAX_PAYLOAD_CHARS })
      .url,
  ).toBe('https://[REDACTED]...<truncated>');
});

test.each([
  ['that names user info', 'see https://ada:S3CRET@host%zz/ ok', 'see https://[REDACTED]/ ok'],
  ['whose password holds a slash', 'see https://ada:pa/S3CRET@host/ ok', 'see https://[REDACTED]'],
  ['whose password holds a space', 'see https://ada:pa S3CRET@host/ ok', 'see https://[REDACTED]'],
  ['cut inside its password', 'see https://ada:;S3CRET', 'see https://[REDACTED]'],
  ['with a short slash', 'see https://ada:pa/ss@host/ ok', 'see https://[REDACTED]'],
  ['cut after an apostrophe', "see https://ada:pa'ss", 'see https://[REDACTED]'],
  [
    'with a backslash',
    String.raw`see https://ada:\S3CRET@host/ ok`,
    'see https://REDACTED:REDACTED@host/ ok',
  ],
  ['whose port is too long', 'https://ada:65536/S3CRET@h ok', 'https://[REDACTED]'],
  ['cut after an at sign', 'see https://ada:@}S3CRET', 'see https://[REDACTED]'],
  ['with an apostrophe for a host', "'' https://',S3CRET ok", "'' https://[REDACTED] ok"],
  ['with a query', 'see https://host%zz/cb?code=C0DE ok', 'see https://[REDACTED]/cb?REDACTED ok'],
])('a URL whose authority does not parse is hidden %s', (_name, text, expected) => {
  expect(redactNetworkLogText(text)).toBe(expected);
});

test.each([
  [
    'query',
    "{'url':'https://h.test/x?a=1','password':'S3 CRET'}",
    "{'url':'https://h.test/x?REDACTED",
  ],
  [
    'authority',
    "{'url':'https://h.test','password':'S3 CRET'}",
    "{'url':'https://h.test','password':[REDACTED]",
  ],
])(
  'a single-quoted URL that ends in its %s shows none of the fields after it',
  (_name, text, expected) => {
    expect(redactNetworkLogText(text)).toBe(expected);
  },
);

/** Text where two credential shapes overlap, so a rule that rewrote the text would hide one from the next. */
const OVERLAPPING_CREDENTIALS = [
  ['a quoted key', "{'cookie Bearer metadata': 'S3CRET'}", "{'cookie Bearer [REDACTED] [REDACTED]"],
  ['a URL after the bearer scheme', 'Bearer https://h.test/a,b?code=S3CRET', 'Bearer [REDACTED]'],
  ['a secret key after the bearer scheme', 'Bearer cookie: S3CRET', 'Bearer [REDACTED] [REDACTED]'],
  ['a secret assignment after a scheme', 'Bearer password=a,S3CRET&n=1', 'Bearer [REDACTED]'],
  ['a name after a scheme', 'Bearer authorization: Basic S3CRET', 'Bearer [REDACTED] [REDACTED]'],
  ['a bearer token as a bare field value', '{"token": Bearer S3+CRET}', '{"token": [REDACTED]'],
  ['a bearer token after a quote', "{'note': 'Bearer S3+CRET=='}", "{'note': 'Bearer [REDACTED]"],
  ['a bearer token holding an apostrophe', "Bearer it's+S3CRET ok", 'Bearer [REDACTED] ok'],
  ['a name that ends another value', 'password=a,cookie: S3CRET ok', 'password=[REDACTED]'],
  ['a name that ends a line', 'password: a, cookie:\n"S3CRET"', 'password: [REDACTED][REDACTED]'],
  ['a repeated bearer scheme', 'Bearer Bearer ab+S3CRET ok', 'Bearer [REDACTED] ok'],
  ['a scheme within a bearer token', 'Bearer x=(Bearer ab+S3CRET== ok', 'Bearer [REDACTED] ok'],
  ['a scheme in a later field', "Bearer {'note':'Bearer ab+S3CRET=='} ok", 'Bearer [REDACTED] ok'],
] as const;

/** Fields whose value ends where no quote, bracket or comma says so. */
const OPEN_ENDED_FIELDS = [
  ['a cookie line', 'Cookie: sid=1; session=S3CRET\r\nHost: h', 'Cookie: [REDACTED]\r\nHost: h'],
  ['a folded line', 'token: a\r\n S3CRET\r\nHost: h', 'token: [REDACTED]\r\nHost: h'],
  ['a value with spaces', 'password: correct horse S3CRET', 'password: [REDACTED]'],
  ['a quote within a value', `password="a"S3CRET"`, 'password=[REDACTED]'],
  ['a separator after a blank line', 'password\n\n= S3CRET', 'password\n\n= [REDACTED]'],
  ['a value on the next line', 'password:\nS3CRET', 'password:[REDACTED]'],
  ['a YAML block', 'tokens:\n  access: S3CRET', 'tokens:[REDACTED]'],
  ['a PEM value', 'private_key=-----BEGIN KEY-----\nS3CRET', 'private_key=[REDACTED]'],
  ['a Ruby hash', '{"password"=>"S3CRET"}', '{"password"=[REDACTED]'],
  ['a name written with a space', 'API key: S3CRET', 'API key: [REDACTED]'],
  ['a name with a subscript', 'user[key]=S3CRET', 'user[key]=[REDACTED]'],
  ['an XML element', '<ns:password>S3CRET</ns:password>', '<ns:password>[REDACTED]'],
  ['an XML element, attributes', '<Token type="x">S3CRET</Token>', '<Token type="x">[REDACTED]'],
  ['an HTML input', '<input name="token" value="S3CRET">', '<input name="token" value=[REDACTED]'],
  [
    'a multipart field',
    'form-data; name="password"\r\n\r\nS3CRET\r\n--b--',
    'form-data; name="password"\r\n\r\n[REDACTED]',
  ],
  ['a quoted bearer token', 'Bearer "S3CRET" ok', 'Bearer "[REDACTED] ok'],
  ['an apostrophe in a form value', "password=it's-S3CRET&next=1", 'password=[REDACTED]'],
  ['a comma in a form value', 'password=a,S3CRET&next=1', 'password=[REDACTED]'],
  ['a semicolon in a form value', 'token=a;S3CRET&next=1', 'token=[REDACTED]'],
  ['a marker the text held', 'password=[REDACTED]S3CRET rest', 'password=[REDACTED]'],
  ['a marker after a name', 'Authorization: [REDACTED]S3CRET', 'Authorization: [REDACTED]'],
  ['a spaced name of two plain words', 'user code: S3CRET', 'user code: [REDACTED]'],
  ['hexadecimal quotes', '&#x22;password&#x22;:&#x22;S3CRET', '&#x22;password&#x22;:[REDACTED]'],
  ['no URL scheme', 'Location: //ada:S3CRET@h.test/x', 'Location: //REDACTED:REDACTED@h.test/x'],
  ['a number after a name', 'password:8443', 'password:[REDACTED]'],
  ['a number after a blank', 'token: 443', 'token: [REDACTED]'],
  ['a number after a two-part name', 'token.example:443', 'token.example:[REDACTED]'],
  ['a number that text follows', 'a.token.value:12!S3CRET', 'a.token.value:[REDACTED]'],
  ['a quoted `key`', 'data: {"app key" : "S3CRET"', 'data: {"app key" : [REDACTED]'],
  ['an SQL name', 'set `password` = S3CRET, `id` = 1', 'set `password` = [REDACTED]'],
  ['an SQL `key`', 'set `app key` = S3CRET', 'set `app key` = [REDACTED]'],
  ['a quote before an SQL name', 'key" `x` = S3CRET', 'key" `x` = [REDACTED]'],
  ['two names, one quoted', 'password" x-auth=a\nS3CRET', 'password" x-auth=[REDACTED]'],
  ['a hexadecimal name', String.raw`p\x61ssword=S3CRET`, String.raw`p\x61ssword=[REDACTED]`],
  ['a number after a dotted name', 'user.password:8443', 'user.password:[REDACTED]'],
  [
    'a name in a path',
    'https://h.test/a.b.password:8443',
    'https://h.test/a.b.password:[REDACTED]',
  ],
  ['a session ID in a path', 'GET /a;jsessionid=S3CRET ok', 'GET /a;jsessionid=[REDACTED]'],
] as const;

/**
 * An entry that carries the text in every field the projection redacts, and once inside a JSON string. Where
 * the text is a name, its value is the marker, which a name holding a secret word shows anyway.
 */
const entryHolding = (text: string): NetworkProviderEntry => ({
  url: text,
  requestHeaders: { 'X-Debug': text, [text]: '[REDACTED]' },
  responseHeaders: { 'X-Debug': text },
  requestBody: text,
  responseBody: JSON.stringify({ note: text, [text]: '[REDACTED]' }),
  metadata: { error: text, [text]: '[REDACTED]' },
});

const projectHolding = (text: string) =>
  projectNetworkProviderEntry(entryHolding(text), {
    include: 'all',
    maxPayloadChars: MAX_PAYLOAD_CHARS * 64,
  });

test.each([
  [
    'a string in single quotes before it ends in token padding',
    "b'Bearer abc+def/ghi==' GET https://h.test/a',b?code=S3CRET",
    "b'Bearer [REDACTED] GET https://h.test/a',b?REDACTED",
  ],
  [
    'its path holds what could close and open a string',
    "b'Bearer abc+def/ghi==' GET https://h.test/a','b?code=S3CRET",
    "b'Bearer [REDACTED] GET https://h.test/a','b?REDACTED",
  ],
  [
    'a string before it lost its opening quote',
    "abc==' GET https://h.test/a','b?code=S3CRET",
    "abc==' GET https://h.test/a','b?REDACTED",
  ],
  [
    'a word before it starts with an apostrophe',
    "'tis https://h.test/a',b?code=S3CRET",
    "'tis https://h.test/a',b?REDACTED",
  ],
  [
    'its path holds what could close and open a string after that word',
    "'tis https://h.test/a','b?code=S3CRET",
    "'tis https://h.test/a','b?REDACTED",
  ],
  [
    'its query holds an apostrophe and a comma after that word',
    "'tis https://h.test/a?code=a',S3CRET ok",
    "'tis https://h.test/a?REDACTED ok",
  ],
  [
    'its query holds a whole string after that word',
    "'tis https://h.test/a?code=a','S3CRET ok",
    "'tis https://h.test/a?REDACTED ok",
  ],
  [
    'its query holds JSON',
    'GET https://h.test/a?f={"a":"b"}&code=S3CRET ok',
    'GET https://h.test/a?REDACTED ok',
  ],
  [
    'it is in a hash',
    'GET https://h.test/#/cb?code=S3CRET ok',
    'GET https://h.test/#/cb?REDACTED ok',
  ],
  ['it is a fragment', 'GET https://h.test/cb#code=S3CRET ok', 'GET https://h.test/cb#REDACTED ok'],
  ['it has no scheme', 'Location: /cb?code=S3CRET ok', 'Location: /cb?REDACTED ok'],
  ['it has no slash', 'cb?code=S3CRET ok', 'cb?REDACTED ok'],
  ['it holds no field', 'GET /cb?S3CRET ok', 'GET /cb?REDACTED ok'],
  [
    'a path with an apostrophe comes between it and the string',
    "'ok' https://h.test/a',b 'x' https://h.test/a','b?code=S3CRET",
    "'ok' https://h.test/a',b 'x' https://h.test/a','b?REDACTED",
  ],
])('a URL hides its query in every field when %s', (_name, text, expected) => {
  expect(projectHolding(text)).toEqual({
    ...entryHolding(expected),
    url: expected.replace(/ ok$/, ''),
  });
});

/** The value as JSON that holds it as a string, that many times over. */
const nestedJson = (value: string, levels: number): string =>
  levels === 0 ? value : nestedJson(JSON.stringify({ payload: value }), levels - 1);
const ESCAPED_QUOTE = String.raw`\"`;
const NESTED_FIELDS = JSON.stringify({ password: 'S3 "CRET', user: 'S3CRET' });
/** Text up to and with the colon after its first secret name, and the marker for all that follows. */
const shownToName = (text: string, name = 'password') => {
  const [shown = ''] = /^[^:]*: */.exec(text.slice(text.indexOf(name))) ?? [];
  return `${text.slice(0, text.indexOf(name))}${shown}[REDACTED]`;
};
const nestedCases = [
  ...[1, 2, 3, 6].map(
    (levels) =>
      [`a field of JSON nested ${levels} deep`, nestedJson(NESTED_FIELDS, levels)] as const,
  ),
  ['a nested object', nestedJson('{"password":{"a":"}S3CRET","b":["S3CRET"]},"n":1}', 1)],
  ...[String.raw`\u0022`, String.raw`\x22`, '&quot;', '&#34;', '%22'].map(
    (quote) =>
      [
        `quotes spelled ${quote}`,
        nestedJson(NESTED_FIELDS, 1).replaceAll(ESCAPED_QUOTE, quote),
      ] as const,
  ),
  ['a name spelled with escapes', nestedJson(String.raw`{"p\u0061ssword":"S3CRET"}`, 1)],
  ['JSON printed as a Python string', String.raw`b'{"password":"a\\"S3CRET"}'`],
  ['a quoted argument', String.raw`{"q":"login(password: \"S3 CRET\")"}`],
] as const;
/** Text that does not parse as JSON and holds secrets behind escapes. */
const ESCAPED_SECRETS: readonly (readonly [name: string, text: string, expected: string])[] = [
  ...nestedCases.map(([name, text]): readonly [string, string, string] => [
    name,
    `data: ${text}`,
    shownToName(`data: ${text}`, 'ssword'),
  ]),
  [
    'a bearer token after a line break',
    String.raw`data: {"q":"x\nBearer S3+CRET"}`,
    String.raw`data: {"q":"x\nBearer [REDACTED]`,
  ],
  [
    'a URL with escaped slashes',
    String.raw`data: {"u":"https:\/\/ada:S3CRET@h.test\/cb?code=S3CRET"}`,
    String.raw`data: {"u":"https:\/\/REDACTED:REDACTED@h.test\/cb?REDACTED`,
  ],
];

test.each([...OVERLAPPING_CREDENTIALS, ...OPEN_ENDED_FIELDS, ...ESCAPED_SECRETS])(
  'a projection hides every credential in every field: %s',
  (_name, text, expected) => {
    expect(projectHolding(text)).toEqual(entryHolding(expected));
  },
);

test.each([
  'postgres://token:1234#S3CRET@db.test/app',
  'postgres://token:1234/S3CRET@db.test/app',
  'https://token:1234,S3CRET x',
  'https://token:1234"S3CRET',
  'route:/password:1234,S3CRET x',
  'invalid value at:/password:4821',
  'body:/password:1234/S3CRET',
  '//password:8443',
  String.raw`see C:\token:1234/S3CRET`,
  String.raw`see C:\\token:1234/S3CRET`,
  'auth.token.v1:1234:S3CRET',
  'auth.token.v1:1234',
  'app.user.password:1234',
  'file:///token:1234/S3CRET',
  'invalid value at:/user.password.old:4821',
  'auth.token.value:123456',
  'auth.token.value:65536',
  'user.password.old:1234;S3CRET',
  'user.password.value:1234,S3CRET',
  'user.password.old:1234/S3CRET',
])('digits after a secret name are no port unless a host and its end show it: %s', (text) => {
  const shown = text.slice(0, text.search(/:\d/) + 1);
  expect(projectHolding(text)).toEqual(entryHolding(`${shown}[REDACTED]`));
});

test.each(['postgres://token:1234/S3CR', 'user.password.old:12', 'user.password.old:1234,'])(
  'a port is hidden where the cut may leave out the rest of a password: %s',
  (text) => {
    const shown = text.slice(0, text.search(/:\d/) + 1);
    expect(redactNetworkLogText(text, true)).toBe(`${shown}[REDACTED]`);
    expect(redactNetworkLogText(`${text} `, true)).toBe(`${text} `);
  },
);

test.each([
  'secret/app:prod',
  'token (expires 10:30)',
  'secret app=prod',
  'password http://h:1/x',
  'token http://h',
])('a quoted name is read whole, whatever it holds: %s', (name) => {
  for (const quote of ['"', "'", '`', String.raw`\"`]) {
    const shown = `failed: {${quote}${name}${quote}:`;
    expect(redactNetworkLogText(`${shown}${quote}S3CRET${quote}}`)).toBe(`${shown}[REDACTED]`);
    expect(redactNetworkLogText(`${shown} S3CRET`)).toBe(`${shown} [REDACTED]`);
  }
  const body = JSON.stringify({ [name]: 'S3CRET' });
  expect(projectBody(`${body}\n{"n":1}`)).toBe(`{"${name}":"[REDACTED]"}\n{"n":1}`);
});

test.each([1, 2, 3])('a JSON body cut inside JSON nested %i deep hides its secrets', (levels) => {
  const body = nestedJson(NESTED_FIELDS, levels).slice(0, -4 * levels);
  expect(
    projectNetworkProviderEntry(
      { requestBody: body, responseBody: body },
      { include: 'body', maxPayloadChars: MAX_PAYLOAD_CHARS * 8 },
    ),
  ).toEqual({ requestBody: shownToName(body), responseBody: shownToName(body) });
});

test('a header value that is whole JSON holding JSON as a string hides its secrets', () => {
  const whole = nestedJson(NESTED_FIELDS, 1);
  expect(
    projectNetworkProviderEntry(
      { responseHeaders: { 'X-Debug': whole }, metadata: { error: whole } },
      { include: 'headers', maxPayloadChars: MAX_PAYLOAD_CHARS * 4 },
    ),
  ).toEqual({
    responseHeaders: { 'X-Debug': shownToName(whole) },
    metadata: { error: shownToName(whole) },
  });
});

test.each([
  ['a drive path', 'open C:/Users/ada/App.TXT'],
  ['a URL with no path', 'GET https://example.test'],
  ['a bare scheme', 'expected an https:// URL'],
  ['HTML', '<html><body>No route</body></html>'],
  ['a custom scheme with nothing to hide', 'open MyApp://Items/1#top'],
  ['a Windows path', String.raw`open C:\new\users\ada failed`],
  ['a nested field that is not secret', `data: ${nestedJson('{"user":"ada","n":1}', 2)}`],
  ['a cut escape', String.raw`{"note":"a\u00`],
  ['a port after a secret word', 'dial tcp token.example.com:443: connect: connection refused'],
  ['a port in a host header', 'Host: token.example.com:8443\r\nAccept: */*'],
  ['a port in a URL', 'GET https://auth-token.example.com:8443/v1/items failed'],
  ['a port after a one-word host', 'GET https://token:8443/v1 failed'],
  ['a port ending a URL', '(https://token.example.com:8443), https://token.test:443: refused'],
  ['headers that end in a secret word', 'HTTP/1.1 200 OK\r\nVary: Cookie\r\n\r\norder 17 shipped'],
  ['a paragraph that ends in a secret word', 'Enter your password\n\nThen press Continue.'],
  ['a port in an escaped URL', String.raw`{"u":"https:\/\/auth-token.test:8443\/v1","n":`],
  [
    'a word that only holds a short name',
    'code: 5, passed: 2, bypass: 1, pinned: 4, spin: 6, author: 3, x-author: 7, session_count: 8',
  ],
])('text with no credential keeps its exact spelling: %s', (_name, text) => {
  expect(redactNetworkLogText(text)).toBe(text);
});

test('a port after a secret word keeps the rest of a URL, its user info hidden', () => {
  const url = 'https://ada:S3CRET@token.example.com:8443/v1/items?x=1';
  expect(projectHolding(url).url).toBe(
    'https://REDACTED:REDACTED@token.example.com:8443/v1/items?REDACTED',
  );
});

const SECRET_NAMES = [
  'X-Access-Key X-Private-Key passwd pass db_pass pin userPin passcode otpCode userOtp userOTP',
  'credentials X-Amz-Signature user_code device_code code_verifier codeVerifier pwd otp login_otp',
  'passphrase session_id session-id sessionId Ocp-Apim-Subscription-Key x-functions-key',
  'X-Auth-Key X-CSRF X-Auth Authentication X-Session',
].flatMap((names) => names.split(' '));

test.each(SECRET_NAMES)('%s names a secret in a header, a JSON body and text', (name) => {
  const projected = projectNetworkProviderEntry(
    {
      requestHeaders: { [name]: 'S3CRET' },
      requestBody: JSON.stringify({ [name]: 'S3CRET' }),
      responseBody: `a=1&${name}=S3CRET`,
    },
    { include: 'all', maxPayloadChars: MAX_PAYLOAD_CHARS },
  );
  expect(projected).toEqual({
    requestHeaders: { [name]: '[REDACTED]' },
    requestBody: JSON.stringify({ [name]: '[REDACTED]' }),
    responseBody: `a=1&${name}=[REDACTED]`,
  });
});

/** Wide enough to show a long key and the value after it. */
const CUT_JSON_CAP = 1024;
/** A JSON body the capture cut, so it cannot parse: the head the cap can show, then the cut. */
const cutJson = (head: string) => `${head}${'x'.repeat(CUT_JSON_CAP * 32)}`;
const projectCutJson = (requestBody: string) =>
  projectNetworkProviderEntry({ requestBody }, { include: 'body', maxPayloadChars: CUT_JSON_CAP })
    .requestBody;
const cutAtCap = (shown: string) => `${shown.slice(0, CUT_JSON_CAP)}...<truncated>`;
const LONG_JSON_KEY = 'k'.repeat(CUT_JSON_CAP / 2);

test.each([
  [
    'a key spelled with escapes',
    cutJson(String.raw`{"p\u0061ssword":"S3CRET","pad":"`),
    cutAtCap(`{"password":"[REDACTED]","pad":"${'x'.repeat(CUT_JSON_CAP)}`),
  ],
  [
    'a key longer than any key pattern bound',
    cutJson(`{"${LONG_JSON_KEY}_password":"S3CRET","pad":"`),
    cutAtCap(`{"${LONG_JSON_KEY}_password":"[REDACTED]","pad":"${'x'.repeat(CUT_JSON_CAP)}`),
  ],
  [
    'a short secret name',
    cutJson('{"pin":"1234","pad":"'),
    cutAtCap(`{"pin":"[REDACTED]","pad":"${'x'.repeat(CUT_JSON_CAP)}`),
  ],
  [
    'JSON lines, the last one cut',
    cutJson('{"id":1}\n{"id":2}\n{"id":3,"pad":"'),
    cutAtCap(`{"id":1}\n{"id":2}\n{"id":3,"pad":"${'x'.repeat(CUT_JSON_CAP)}`),
  ],
  [
    'a secret object that runs past the cut',
    cutJson('{"n":1,"tokens":{"access":"S3CRET","pad":"'),
    '{"n":1,"tokens":"[REDACTED]"...<truncated>',
  ],
  ['a key the cut ends', `{"n":1,"pass${'x'.repeat(CUT_JSON_CAP * 32)}`, '{"n":1,...<truncated>'],
])('a cut JSON body is redacted up to the cut: %s', (_name, body, expected) => {
  expect(projectCutJson(body)).toBe(expected);
});

test('a body that only looks like JSON at its start is redacted as text', () => {
  expect(projectBody('[INFO] login password=S3CRET ok')).toBe('[INFO] login password=[REDACTED]');
});

test('the included headers of one side share one output budget, names and values together', () => {
  const requestHeaders = Object.fromEntries(
    Array.from({ length: 40 }, (_, index) => [`X-H-${index}`, 'v'.repeat(MAX_PAYLOAD_CHARS)]),
  );
  const projected = projectNetworkProviderEntry(
    { requestHeaders, responseHeaders: { 'X-R': 'ok' } },
    { include: 'headers', maxPayloadChars: MAX_PAYLOAD_CHARS },
  );
  // The value is cut to what the braces, the name and the truncation marker leave.
  const valueRoom = MAX_PAYLOAD_CHARS - JSON.stringify({ 'X-H-0': '...<truncated>' }).length;
  expect(projected.requestHeaders).toEqual({
    'X-H-0': `${'v'.repeat(valueRoom)}...<truncated>`,
  });
  expect(projected.responseHeaders).toEqual({ 'X-R': 'ok' });
});

const projectHeaders = (requestHeaders: Readonly<Record<string, string>>) =>
  projectNetworkProviderEntry(
    { requestHeaders },
    { include: 'headers', maxPayloadChars: MAX_PAYLOAD_CHARS },
  ).requestHeaders ?? {};
const FILLER = { a: 'v'.repeat(MAX_PAYLOAD_CHARS / 2) };
const OVERSIZED_NAME = 'n'.repeat(MAX_PAYLOAD_CHARS * 2);
const ROOM_AFTER_FILLER = MAX_PAYLOAD_CHARS - JSON.stringify(FILLER).length;
/** A name that leaves `room` characters for its serialized value after the filler header. */
const nameLeaving = (room: number) => 'n'.repeat(ROOM_AFTER_FILLER - ',"":'.length - room);

test.each([
  ['a name longer than the room left', { ...FILLER, [OVERSIZED_NAME]: 'x' }, FILLER],
  ['an oversized name before one that fits', { [OVERSIZED_NAME]: 'x', b: 'ok' }, { b: 'ok' }],
  [
    'a name too long to cut',
    { ...FILLER, [nameLeaving(15)]: 'v'.repeat(MAX_PAYLOAD_CHARS) },
    FILLER,
  ],
  ['a secret name with no room to redact', { ...FILLER, [`${nameLeaving(16)}token`]: 'x' }, FILLER],
])('a header whose name and least value do not fit is omitted: %s', (_name, headers, expected) => {
  expect(projectHeaders(headers)).toEqual(expected);
});

test.each([
  ['a value that fits exactly', { ...FILLER, [nameLeaving(4)]: 'ok' }],
  ['a marker that fits exactly', { ...FILLER, [nameLeaving(16)]: 'v'.repeat(MAX_PAYLOAD_CHARS) }],
  ['quotes', { 'X-Q': '"'.repeat(MAX_PAYLOAD_CHARS) }],
  ['backslashes', { 'X-Q': '\\'.repeat(MAX_PAYLOAD_CHARS) }],
  ['control characters', { 'X-Q': '\u0001'.repeat(MAX_PAYLOAD_CHARS) }],
  ['a quoted name', { ['"'.repeat(8)]: 'v'.repeat(MAX_PAYLOAD_CHARS) }],
  ['surrogate pairs', { 'X-Q': '\u{1F600}'.repeat(MAX_PAYLOAD_CHARS) }],
])('the serialized headers of one side fill the cap and never pass it: %s', (_name, headers) => {
  const projected = projectHeaders(headers);
  const { length } = JSON.stringify(projected);
  expect(Object.keys(projected)).toEqual(Object.keys(headers));
  expect(length).toBeLessThanOrEqual(MAX_PAYLOAD_CHARS);
  // One more character of the value would not fit; the longest escape here is six characters.
  expect(length).toBeGreaterThan(MAX_PAYLOAD_CHARS - 6);
});

test('folding stops once the headers read reach what the cap and its redaction margin can use', () => {
  const headerChars = 100;
  const headers = Array.from({ length: 1_000 }, (_, index) => ({
    name: `X-H-${index}`,
    value: 'v'.repeat(headerChars),
  }));
  const folded = foldNetworkHeaders(headers, MAX_PAYLOAD_CHARS);
  expect(Object.keys(folded)).toEqual(['X-H-0', 'X-H-1', 'X-H-2', 'X-H-3', 'X-H-4', 'X-H-5']);
});

test('folding joins repeated names in arrival order and keeps prototype names as plain headers', () => {
  expect(
    Object.entries(
      foldNetworkHeaders(
        [
          { name: 'Accept', value: 'a' },
          { name: '__proto__', value: 'p' },
          { name: 'Accept', value: 'b' },
        ],
        MAX_PAYLOAD_CHARS,
      ),
    ),
  ).toEqual([
    ['Accept', 'a, b'],
    ['__proto__', 'p'],
  ]);
});
