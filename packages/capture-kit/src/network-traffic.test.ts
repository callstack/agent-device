import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { mergeNetworkScans, readRecentNetworkTrafficFromText } from './network-traffic.ts';

const PARSER_OPTIONS = {
  path: '/sessions/one/app.log',
  exists: true,
  backend: 'ios-simulator' as const,
  maxEntries: 5,
  include: 'all' as const,
  maxPayloadChars: 2048,
  maxScanLines: 100,
};

// Synthetic harmless markers. Each secret is spelled with a JSON escape in the raw log line, so
// the configured rule cannot match the raw spelling but matches the value JSON decoding yields.
const DECODED_URL = String.raw`2026-02-24T10:00:00Z {"method":"GET","url":"https://api.example.test/v1/items?token\u003dSYNTHURLMARKER","statusCode":200}`;
const DECODED_HEADERS = String.raw`2026-02-24T10:00:01Z {"method":"POST","url":"https://api.example.test/login","headers":{"x-auth":"Bearer\u0020SYNTHHEADERMARKER"},"statusCode":401}`;
const DECODED_BODY = String.raw`2026-02-24T10:00:02Z {"method":"POST","url":"https://api.example.test/form","requestBody":"password\u003dSYNTHBODYMARKER","statusCode":200}`;

test('a secret decoded from an embedded URL is redacted before the entry is shown', () => {
  const { dump } = readRecentNetworkTrafficFromText(`${DECODED_URL}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/token=\w+/gi],
  });

  assert.equal(dump.entries.length, 1);
  // The rule replaces its whole match, so the decoded query loses `token=<secret>` as one unit.
  assert.equal(dump.entries[0]?.url, 'https://api.example.test/v1/items?[REDACTED]');
});

test('every configured rule applies to a decoded field', () => {
  const { dump } = readRecentNetworkTrafficFromText(
    '2026-02-24T10:00:05Z {"method":"GET","url":"https://api.example.test/v1/items?token\\u003dSYNTHURLMARKER&sig\\u003dSYNTHSIGMARKER","statusCode":200}\n',
    { ...PARSER_OPTIONS, redactPatterns: [/token=\w+/gi, /sig=\w+/gi] },
  );

  assert.equal(dump.entries[0]?.url, 'https://api.example.test/v1/items?[REDACTED]&[REDACTED]');
});

test('a secret decoded from embedded headers is redacted before the entry is shown', () => {
  const { dump } = readRecentNetworkTrafficFromText(`${DECODED_HEADERS}\n`, {
    ...PARSER_OPTIONS,
    // A bearer token holds no quote or space; the pattern must not run past the value's close.
    redactPatterns: [/Bearer\s+[^\s"]+/gi],
  });

  assert.equal(dump.entries[0]?.headers, '{"x-auth":"[REDACTED]"}');
});

test('a secret decoded from an embedded body is redacted before the entry is shown', () => {
  const { dump } = readRecentNetworkTrafficFromText(`${DECODED_BODY}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/password=\w+/gi],
  });

  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]');
});

test('a decoded secret inside the payload cap is redacted before the cut', () => {
  const line = `2026-02-24T10:00:03Z {"method":"POST","url":"https://api.example.test/cut","requestBody":"${'A'.repeat(20)} password\\u003dSYNTHLIMITMARKER ${'B'.repeat(60)}","statusCode":200}`;
  const { dump } = readRecentNetworkTrafficFromText(`${line}\n`, {
    ...PARSER_OPTIONS,
    maxPayloadChars: 64,
    redactPatterns: [/password=\w+/gi],
  });

  // The rule ran on the whole decoded value before the cap, so the cut clips the mask, never the secret.
  const shown = dump.entries[0]?.requestBody ?? '';
  assert.doesNotMatch(shown, /SYNTHLIMITMARKER/);
  assert.match(shown, /\.\.\.<truncated>$/);
});

test('a line with no embedded JSON keeps the raw redaction its writer applied', () => {
  // The parser redacts decoded fields only; the raw line reaches it already redacted by the sink,
  // so a raw-spelled secret here is the writer's contract, not this boundary's.
  const { dump } = readRecentNetworkTrafficFromText(
    '2026-02-24T10:00:04Z GET https://api.example.test/ordinary status=200\n',
    {
      ...PARSER_OPTIONS,
      redactPatterns: [/token=\w+/gi],
    },
  );

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.url, 'https://api.example.test/ordinary');
});

test('decoded fields pass through unchanged when no rules are configured', () => {
  const { dump } = readRecentNetworkTrafficFromText(`${DECODED_URL}\n`, PARSER_OPTIONS);

  assert.equal(dump.entries[0]?.url, 'https://api.example.test/v1/items?token=SYNTHURLMARKER');
});

// A secret nested deep inside embedded JSON: the line-level rules read through the escapes and
// hide it at any depth, and with no rules the line passes through exactly as it arrived.
const DEEP_BODY_LINE = (body: string) =>
  `2026-02-24T10:00:06Z {"method":"POST","url":"https://api.example.test/deep","responseBody":${body},"statusCode":200}`;
const DEEP_NESTED_SECRET = `${'['.repeat(70)}"token\\u003dSYNTHDEEPMARKER"${']'.repeat(70)}`;

test('a deep decoded value is left untouched when no rules are configured', () => {
  const { dump } = readRecentNetworkTrafficFromText(`${DEEP_BODY_LINE(DEEP_NESTED_SECRET)}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [],
  });

  assert.equal(
    dump.entries[0]?.responseBody,
    DEEP_NESTED_SECRET.replaceAll(String.raw`\u003d`, '='),
  );
});

test('a deeply nested decoded secret is hidden at any depth when rules are configured', () => {
  const { dump } = readRecentNetworkTrafficFromText(`${DEEP_BODY_LINE(DEEP_NESTED_SECRET)}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/token=\w+/gi],
  });

  const shown = dump.entries[0]?.responseBody ?? '';
  assert.doesNotMatch(shown, /SYNTHDEEPMARKER/);
  assert.match(shown, /\[REDACTED\]/);
});

test('the serialized response carries no marker, the raw line included', () => {
  const { dump } = readRecentNetworkTrafficFromText(`${DECODED_URL}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/token=\w+/gi],
  });

  assert.doesNotMatch(JSON.stringify(dump), /SYNTHURLMARKER/);
  assert.equal(
    dump.entries[0]?.raw,
    '2026-02-24T10:00:00Z {"method":"GET","url":"https://api.example.test/v1/items?[REDACTED]","statusCode":200}',
  );
});

test('raw-line fallbacks carry the redaction too, escaped spellings included', () => {
  const line = String.raw`2026-02-24T10:00:07Z GET https://api.example.test/f?token\u003dSYNTHFALLBACK status=200 requestBody: password\u003dSYNTHBODYFALLBACK`;
  const { dump } = readRecentNetworkTrafficFromText(`${line}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/token=\w+/gi, /password=\w+/gi],
  });

  // The URL fallback reads the redacted line; the rule consumes its whole match, and the URL
  // character class ends the match at the mask's `]`.
  assert.match(dump.entries[0]?.url ?? '', /^https:\/\/api\.example\.test\/f\?\[REDACTED/);
  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(dump), /SYNTHFALLBACK|SYNTHBODYFALLBACK/);
});

test('requests differing only by a redacted secret survive the merge; true duplicates collapse', () => {
  const scanOf = (marker: string) =>
    readRecentNetworkTrafficFromText(
      `2026-02-24T10:00:08Z GET https://api.example.test/a?token\\u003d${marker} status=200\n`,
      { ...PARSER_OPTIONS, redactPatterns: [/token=\w+/gi] },
    );
  const first = scanOf('SYNTHAAA');
  const other = scanOf('SYNTHBBB');
  const again = scanOf('SYNTHAAA');

  // The redacted urls are identical, so only the scan-local identities keep them apart.
  const merged = mergeNetworkScans(mergeNetworkScans(first, other), again);
  assert.equal(merged.dump.entries.length, 2);
  assert.doesNotMatch(JSON.stringify(merged.dump), /SYNTH/);
});

test('an anchored whole-value rule redacts a decoded body and nested header in raw and fields', () => {
  const line = String.raw`2026-02-24T10:00:09Z {"method":"POST","url":"https://api.example.test/anchor","headers":{"x-auth":"Bearer\u0020SYNTHNESTEDHEADER"},"requestBody":"SYNTHBODYWHOLE","statusCode":200}`;
  const { dump } = readRecentNetworkTrafficFromText(`${line}\n`, {
    ...PARSER_OPTIONS,
    // Anchored to the whole value: the line-level reading cannot match them inside the line.
    redactPatterns: [/^SYNTHBODYWHOLE$/g, /^Bearer SYNTHNESTEDHEADER$/g],
  });

  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]');
  assert.equal(dump.entries[0]?.headers, '{"x-auth":"[REDACTED]"}');
  // The displayed line carries the sanitized record: the JSON span is re-serialized, so raw
  // keeps the structure without any original escaped spelling of a matched value.
  assert.equal(
    dump.entries[0]?.raw,
    '2026-02-24T10:00:09Z {"method":"POST","url":"https://api.example.test/anchor","headers":{"x-auth":"[REDACTED]"},"requestBody":"[REDACTED]","statusCode":200}',
  );
  assert.doesNotMatch(JSON.stringify(dump), /SYNTHBODYWHOLE|SYNTHNESTEDHEADER/);
});

// Two rules cover the same decoded value, one anchored to the whole of it. Masking the line
// before decoding would consume part of the escaped span and the anchored rule could no longer
// match the value JSON decoding yields, leaving the rest of the value shown. The rules instead
// meet the original decoded value, and their combined coverage hides all of it.
test('overlapping anchored rules hide the whole decoded value in both rule orders', () => {
  const line = String.raw`2026-02-24T10:00:10Z {"method":"POST","url":"https://api.example.test/overlap","requestBody":"\u0050REFIXPRIVATE","statusCode":200}`;

  for (const redactPatterns of [
    [/PREFIX/g, /^PREFIXPRIVATE$/g],
    [/^PREFIXPRIVATE$/g, /PREFIX/g],
  ]) {
    const { dump } = readRecentNetworkTrafficFromText(`${line}\n`, {
      ...PARSER_OPTIONS,
      redactPatterns,
    });

    assert.equal(dump.entries[0]?.requestBody, '[REDACTED]');
    // The entire serialized dump: the summary projection and the raw line included.
    assert.doesNotMatch(JSON.stringify(dump), /PREFIX|PRIVATE/);
  }
});

test('a rule that also matches the text around the record masks it in the displayed line', () => {
  const line = String.raw`token=PREFIXSPILL 2026-02-24T10:00:11Z {"method":"POST","url":"https://api.example.test/spill","requestBody":"\u0050REFIXPRIVATE","statusCode":200}`;
  const { dump } = readRecentNetworkTrafficFromText(`${line}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/PREFIX/g, /^PREFIXPRIVATE$/g],
  });

  // The value's coverage comes from the decoded-value reading; the prefix's from the line-level
  // reading of the displayed line. Neither hides the other.
  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]');
  assert.match(dump.entries[0]?.raw ?? '', /^token=\[REDACTED\]SPILL /);
  assert.doesNotMatch(JSON.stringify(dump), /PREFIXPRIVATE/);
});

// The fallback readers extract a field from the line alone; a rule anchored to the whole value
// matches the extracted value but never the line carrying it. The mask belongs on the value's own
// span, so the field and the raw line carry it before any truncation.
test('an anchored fallback field is redacted in the field, the raw line, and the summary', () => {
  const line =
    '2026-02-24T10:00:12Z GET https://api.example.test/leak status=200 requestBody: PRIVATE';
  const options = { ...PARSER_OPTIONS, redactPatterns: [/^PRIVATE$/g] };

  const all = readRecentNetworkTrafficFromText(`${line}\n`, { ...options, include: 'all' });
  assert.equal(all.dump.entries[0]?.requestBody, '[REDACTED]');
  assert.equal(
    all.dump.entries[0]?.raw,
    '2026-02-24T10:00:12Z GET https://api.example.test/leak status=200 requestBody: [REDACTED]',
  );

  // The summary projection shows no body field, yet the raw line still carries the redaction.
  const summary = readRecentNetworkTrafficFromText(`${line}\n`, {
    ...options,
    include: 'summary',
  });
  assert.equal(summary.dump.entries[0]?.requestBody, undefined);
  assert.doesNotMatch(JSON.stringify(summary.dump), /PRIVATE/);
});

// A rule can span the whitespace a line carries into its terminator. The record meets the rules
// as the source held it — leading and trailing whitespace and the real terminator included — and
// the trim is display, applied after the masks.
test('a rule spanning trailing whitespace and the terminator meets the physical record', () => {
  const line = '2026-02-24T10:00:24Z GET https://api.example.test/ws status=200 body: SECRET  ';
  const { dump } = readRecentNetworkTrafficFromText(`${line}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/SECRET[ ]+\n/g],
  });

  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(dump), /SECRET/);
});

// The value sits before the carriage return: a `.` cannot match it and an unflagged `$` fails
// before it, so the raw-line readers meet the line's trimmed-end view — whose left offsets are
// the line's own — and the mask lands on the value's characters.
test('a whole-value fallback rule meets a value before the carriage return', () => {
  const line =
    '2026-02-24T10:00:25Z GET https://api.example.test/cr status=200 requestBody: PRIVATE\r';
  const { dump } = readRecentNetworkTrafficFromText(`${line}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/^PRIVATE$/g],
  });

  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(dump), /PRIVATE/);
});

// A rule can anchor to the source context around a value instead of the value's own edges: it
// matches the line through its escapes, and the record consumers reparse carries the redaction —
// the original decoded value is never handed to a consumer beside the rendered line.
test('a source-context rule redacts the escaped decoded field consumers reparse', () => {
  const line = String.raw`2026-02-24T10:00:15Z {"method":"POST","url":"https://api.example.test/ctx","requestBody":"\u0050RIVATE","statusCode":200}`;
  const { dump } = readRecentNetworkTrafficFromText(`${line}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/(?<="requestBody":")PRIVATE/g],
  });

  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(dump), /PRIVATE/);
});

test('an anchored prefix rule masks a fallback field prefix and keeps the suffix', () => {
  const line =
    '2026-02-24T10:00:16Z GET https://api.example.test/vis status=200 requestBody: PRIVATE-visible';
  const { dump } = readRecentNetworkTrafficFromText(`${line}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/^PRIVATE/g],
  });

  // Every value match translates onto the field's span: the prefix hides, the suffix stays.
  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]-visible');
  assert.equal(
    dump.entries[0]?.raw,
    '2026-02-24T10:00:16Z GET https://api.example.test/vis status=200 requestBody: [REDACTED]-visible',
  );
});

// A value can need two different decodes to meet one rule: JSON's own \u escape for one half and
// the rule's own literal spelling for the other. A whole-line search cannot find both, because no
// single escape layer holds both; the token scan maps each JSON string token's decode onto the
// token's own source characters instead.
test('a rule meeting a JSON-escaped value finds both the escaped and literal spellings', () => {
  const line = String.raw`2026-02-24T10:00:18Z {"method":"POST","url":"https://example.test","requestBody":"\u0050RIVATE%20X","other":"PRIVATE%20X"}`;
  const { dump } = readRecentNetworkTrafficFromText(`${line}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/^PRIVATE%20X$/g],
  });

  // The escaped body and the literal `other` both meet the anchored rule; the url beside them is
  // an unrelated field and stays.
  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]');
  assert.equal(dump.entries[0]?.url, 'https://example.test');
  assert.doesNotMatch(JSON.stringify(dump), /PRIVATE|RIVATE|%20X/);
});

// A short value's matches must land on the value's own token, not on any text that happens to
// contain it: a whole-line search would corrupt the url spelling `id` inside `identity`, and the
// status number spelling `200` beside the body.
test('anchored short-value rules spare the fields that merely contain the value', () => {
  const idLine =
    '2026-02-24T10:00:20Z {"method":"POST","url":"https://example.test/identity","requestBody":"id","statusCode":200}';
  const idDump = readRecentNetworkTrafficFromText(`${idLine}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/^id$/g],
  });

  assert.equal(idDump.dump.entries[0]?.requestBody, '[REDACTED]');
  assert.equal(idDump.dump.entries[0]?.url, 'https://example.test/identity');
  assert.equal(idDump.dump.entries[0]?.status, 200);

  const statusLine =
    '2026-02-24T10:00:21Z {"method":"POST","url":"https://example.test/codes","requestBody":"200","statusCode":200}';
  const statusDump = readRecentNetworkTrafficFromText(`${statusLine}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/^200$/g],
  });

  assert.equal(statusDump.dump.entries[0]?.requestBody, '[REDACTED]');
  assert.equal(statusDump.dump.entries[0]?.status, 200);
});

// The projection trims the string fields it reads, so a rule anchored to the trimmed URL must
// meet the value inside the padding too: the mask lands on the URL's own characters, and the
// original padded match keeps its coverage. The fields around the url are untouched.
test('a padded JSON url is masked through the normalization the projection applies', () => {
  const line = String.raw`2026-02-24T10:00:23Z {"method":"GET","url":" https://private.test/x ","statusCode":200}`;
  const { dump } = readRecentNetworkTrafficFromText(`${line}\n`, {
    ...PARSER_OPTIONS,
    redactPatterns: [/^https:\/\/private\.test\/x$/g],
  });

  assert.equal(dump.entries[0]?.url, '[REDACTED]');
  assert.equal(dump.entries[0]?.method, 'GET');
  assert.doesNotMatch(JSON.stringify(dump), /private\.test/);
});

// A rule meeting every character of large fields: the mask count grows with the fields, and the
// render combines source, token, and fallback coverage without a cross-product search or a
// spread that can overflow the stack.
test('a per-character rule over large fields renders without overflowing the mask push', () => {
  const line =
    '2026-02-24T10:00:19Z {"method":"POST","url":"https://example.test/x","requestBody":"' +
    'x'.repeat(512) +
    '","responseBody":"' +
    'x'.repeat(1024) +
    '","statusCode":200}';
  const { dump } = readRecentNetworkTrafficFromText(`${line}\n`, {
    ...PARSER_OPTIONS,
    maxPayloadChars: 16_384,
    redactPatterns: [/x/g],
  });

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]'.repeat(512));
  assert.equal(dump.entries[0]?.responseBody, '[REDACTED]'.repeat(1024));
});
test('a field value too deep to serialize drops the field, never a fallback string', () => {
  const deep =
    String.raw`2026-02-24T10:00:17Z {"method":"POST","url":"https://api.example.test/deepbody?token\u003dSECRETVALUE","requestBody":{"nest":` +
    '['.repeat(10_000) +
    ']'.repeat(10_000) +
    '}}';
  const realStringify = JSON.stringify;
  const stringify = vi.spyOn(JSON, 'stringify').mockImplementation(((value: unknown) => {
    if (typeof value === 'object' && value !== null && 'nest' in value) {
      throw new RangeError('Maximum call stack size exceeded');
    }
    return (realStringify as (input: unknown) => string)(value);
  }) as typeof JSON.stringify);

  try {
    const { dump } = readRecentNetworkTrafficFromText(`${deep}\n`, {
      ...PARSER_OPTIONS,
      redactPatterns: [/token=\w+/g],
    });

    // The entry survives: the render applies masks to the line, it never serializes the record.
    assert.equal(dump.entries.length, 1);
    assert.equal(dump.entries[0]?.url, 'https://api.example.test/deepbody?[REDACTED]');
    // The nested field fails closed: no fallback string, no marker anywhere.
    assert.equal(dump.entries[0]?.requestBody, undefined);
    assert.doesNotMatch(JSON.stringify(dump), /SECRETVALUE/);
  } finally {
    stringify.mockRestore();
  }
});

test('a zero-width-only rule allocates no masks and leaves the dump unchanged', () => {
  const { dump } = readRecentNetworkTrafficFromText(`${DECODED_URL}\n`, {
    ...PARSER_OPTIONS,
    // `\\b` matches only the empty string: nothing may redact, and nothing may flood.
    redactPatterns: [/\b/g],
  });

  assert.equal(dump.entries[0]?.url, 'https://api.example.test/v1/items?token=SYNTHURLMARKER');
  assert.doesNotMatch(JSON.stringify(dump), /\[REDACTED\]/);
});

test('parses the existing include projections and newest-first order', () => {
  const { dump } = readRecentNetworkTrafficFromText(
    [
      '2026-02-24T10:00:00Z GET https://api.example.com/profile status=200',
      '2026-02-24T10:00:02Z {"method":"POST","url":"https://api.example.com/login","statusCode":401,"headers":{"x-id":"abc"},"requestBody":{"email":"u@example.com"},"responseBody":{"error":"denied"}}',
      'non-network-line',
    ].join('\n'),
    {
      path: '/sessions/one/app.log',
      exists: true,
      backend: 'ios-simulator',
      maxEntries: 5,
      include: 'all',
      maxPayloadChars: 2048,
      maxScanLines: 100,
    },
  );

  assert.equal(dump.exists, true);
  assert.equal(dump.entries.length, 2);
  assert.deepEqual(
    dump.entries.map(({ method, status }) => ({ method, status })),
    [
      { method: 'POST', status: 401 },
      { method: 'GET', status: 200 },
    ],
  );
  assert.equal(typeof dump.entries[0]?.headers, 'string');
  assert.equal(typeof dump.entries[0]?.requestBody, 'string');
  assert.equal(typeof dump.entries[0]?.responseBody, 'string');
});

test('keeps missing canonical app-log text distinct and merges recovery first', () => {
  const { dump: missing } = readRecentNetworkTrafficFromText('', {
    path: '/sessions/one/app.log',
    exists: false,
    backend: 'android',
    maxEntries: 2,
    include: 'summary',
    maxPayloadChars: 2048,
    maxScanLines: 100,
  });
  const stale = readRecentNetworkTrafficFromText('GET https://stale.example.test status=200', {
    ...missing.limits,
    path: missing.path,
    exists: true,
    backend: 'android',
    include: 'summary',
  });
  const recovered = readRecentNetworkTrafficFromText('GET https://fresh.example.test status=201', {
    ...missing.limits,
    path: `${missing.path} (recovery)`,
    exists: true,
    backend: 'android',
    include: 'summary',
  });

  assert.deepEqual(missing, {
    path: '/sessions/one/app.log',
    exists: false,
    scannedLines: 0,
    matchedLines: 0,
    entries: [],
    unnamedRequests: 0,
    include: 'summary',
    limits: { maxEntries: 2, maxPayloadChars: 2048, maxScanLines: 100 },
  });
  assert.deepEqual(
    mergeNetworkScans(recovered, stale, 2).dump.entries.map(({ url }) => url),
    ['https://fresh.example.test', 'https://stale.example.test'],
  );
});

test('bounds merged network scans while preserving primary entries', () => {
  const scan = (urls: string[], path: string) =>
    readRecentNetworkTrafficFromText(
      [...urls]
        .reverse()
        .map((url) => `GET ${url} status=200`)
        .join('\n'),
      {
        path,
        exists: urls.length > 0,
        backend: 'android',
        maxEntries: 2,
        include: 'summary',
        maxPayloadChars: 2048,
        maxScanLines: 100,
      },
    );
  const urls = (value: ReturnType<typeof scan>) => value.dump.entries.map(({ url }) => url);
  const primary = scan(['https://a.example.test', 'https://b.example.test'], 'primary');
  const secondary = scan(['https://c.example.test', 'https://d.example.test'], 'secondary');
  const primaryBefore = urls(primary);

  assert.deepEqual(urls(mergeNetworkScans(primary, secondary, 2)), [
    'https://a.example.test',
    'https://b.example.test',
  ]);
  assert.deepEqual(urls(primary), primaryBefore);
  assert.deepEqual(urls(mergeNetworkScans(primary, secondary, 1)), ['https://a.example.test']);
  assert.deepEqual(
    urls(
      mergeNetworkScans(
        scan(['https://a.example.test'], 'one'),
        scan(['https://a.example.test', 'https://b.example.test'], 'duplicate'),
        2,
      ),
    ),
    ['https://a.example.test', 'https://b.example.test'],
  );
  assert.deepEqual(urls(mergeNetworkScans(scan([], 'empty-a'), scan([], 'empty-b'), 2)), []);
});

test('keeps Android adjacent enrichment disabled for Apple backends', () => {
  const { dump } = readRecentNetworkTrafficFromText(
    [
      '2026-03-31 17:43:33.031 response code: 200',
      '2026-03-31 17:43:33.032 URL: https://api.example.com/fixture',
    ].join('\n'),
    {
      path: '/sessions/one/app.log',
      exists: true,
      backend: 'macos',
      maxEntries: 5,
      include: 'summary',
      maxPayloadChars: 2048,
      maxScanLines: 100,
    },
  );

  assert.equal(dump.entries[0]?.status, undefined);
  assert.equal(dump.entries[0]?.durationMs, undefined);
});

test('ignores documentation URLs without an explicit network signal', () => {
  const { dump } = readRecentNetworkTrafficFromText(
    '2026-04-02 08:14:44Z config warning. See https://docs.example.test/setup for help.\n',
    {
      path: '/sessions/one/app.log',
      exists: true,
      backend: 'ios-simulator',
      maxEntries: 5,
      include: 'summary',
      maxPayloadChars: 2048,
      maxScanLines: 100,
    },
  );

  assert.deepEqual(dump.entries, []);
});

test('applies a validated absolute line offset to host-selected text', () => {
  const options = {
    path: '/sessions/one/app.log',
    exists: true,
    backend: 'android' as const,
    maxEntries: 5,
    include: 'summary' as const,
    maxPayloadChars: 2048,
    maxScanLines: 100,
  };

  const { dump } = readRecentNetworkTrafficFromText('GET https://example.test status=200', {
    ...options,
    lineNumberOffset: 5000,
  });
  assert.equal(dump.entries[0]?.line, 5001);
  assert.throws(
    () =>
      readRecentNetworkTrafficFromText('GET https://example.test status=200', {
        ...options,
        lineNumberOffset: -1,
      }),
    /non-negative integer/,
  );
});

test('a URL logged mid-sentence drops the separator that follows it', () => {
  const line =
    '2026-09-09 18:22:27.805 Df spicygolf[33656:4505afd] [com.apple.network:connection] [C9 Hostname#c6f77afc:3040 tcp, url: http://localhost:3040/v4/messages/en_US, definite, attribution: developer] start';
  const { dump } = readRecentNetworkTrafficFromText(`${line}\n`, {
    path: 'app.log',
    exists: true,
    backend: 'ios-simulator',
  });

  assert.equal(dump.entries[0]?.url, 'http://localhost:3040/v4/messages/en_US');
});

// Captured from a real iOS simulator app log: `/v4/messages/en_US` opens
// connection 9 and logs its URL, then `/init` reuses connection 9 ~350ms later
// and CFNetwork logs no URL for it anywhere.
const CONNECTION_START =
  '2026-09-09 18:22:27.805 Df spicygolf[33656:4505afd] [com.apple.network:connection] [C9 EA66F890-BE05-450D-BF6E-ADE5ADAC1CB8 Hostname#c6f77afc:3040 tcp, url: http://localhost:3040/v4/messages/en_US, definite, attribution: developer] start';
const OPENING_SUMMARY =
  '2026-09-09 18:22:27.816 Df spicygolf[33656:4505aed] [com.apple.CFNetwork:Summary] Task <10B2F1BA-8C9E-4877-80D2-994F1C3ED74A>.<1> summary for task success {transaction_duration_ms=11, response_status=200, connection=9, protocol="http/1.1", request_bytes=221, response_bytes=1214, cache_hit=true}';
const REUSED_SUMMARY =
  '2026-09-09 18:22:28.167 Df spicygolf[33656:4505ae4] [com.apple.CFNetwork:Summary] Task <2FAEF670-BB27-42A4-ACDD-6B6DF7D11510>.<2> summary for task success {transaction_duration_ms=1, response_status=200, connection=9, reused=1, reused_after_ms=0, request_bytes=236, response_bytes=624, cache_hit=true}';

function iosScan(lines: readonly string[]) {
  return readRecentNetworkTrafficFromText(`${lines.join('\n')}\n`, {
    path: 'app.log',
    exists: true,
    backend: 'ios-simulator',
  });
}

function iosDump(lines: readonly string[]) {
  return iosScan(lines).dump;
}

test('a request that reused a keep-alive connection is reported against its origin', () => {
  const dump = iosDump([CONNECTION_START, OPENING_SUMMARY, REUSED_SUMMARY]);
  const reused = dump.entries.find((entry) => entry.pathUnavailable);

  assert.equal(reused?.url, 'http://localhost:3040');
  assert.equal(reused?.status, 200);
  assert.equal(reused?.durationMs, 1);
  assert.equal(reused?.timestamp, '2026-09-09 18:22:28.167');
});

// The reused task takes its origin from the connection index, and the index reads the scan's
// sanitized records: an anchored rule on the whole origin URL masks it there too. A masked origin
// is not a URL the index can resolve, so the reused task stays unnamed rather than borrowing the
// raw origin — the leak the index used to carry.
test('an anchored origin rule redacts the origin the connection index carries to a reused task', () => {
  const { dump } = readRecentNetworkTrafficFromText(
    `${[CONNECTION_START, REUSED_SUMMARY].join('\n')}\n`,
    {
      path: 'app.log',
      exists: true,
      backend: 'ios-simulator',
      redactPatterns: [/^http:\/\/localhost:3040\/v4\/messages\/en_US$/g],
    },
  );

  assert.equal(
    dump.entries.find((entry) => entry.pathUnavailable),
    undefined,
  );
  assert.equal(dump.unnamedRequests, 1);
  assert.doesNotMatch(JSON.stringify(dump), /localhost:3040/);
});

function iosRecoveryDump(lines: readonly string[]) {
  return readRecentNetworkTrafficFromText(`${lines.join('\n')}\n`, {
    path: 'app.log',
    exists: true,
    backend: 'ios-simulator',
    joinCfNetworkOutcomes: true,
  }).dump;
}

test('history recovery takes an opening entry status and duration from its task summary', () => {
  const [entry] = iosRecoveryDump([CONNECTION_START, OPENING_SUMMARY]).entries;

  assert.equal(entry?.url, 'http://localhost:3040/v4/messages/en_US');
  assert.equal(entry?.status, 200);
  assert.equal(entry?.durationMs, 11);
});

test('a live window keeps the opening line alone unless the caller asks for the join', () => {
  const [entry] = iosDump([CONNECTION_START, OPENING_SUMMARY]).entries;

  assert.equal(entry?.url, 'http://localhost:3040/v4/messages/en_US');
  assert.equal(entry?.status, undefined);
  assert.equal(entry?.durationMs, undefined);
});

test('a recycled connection number does not lend its summary to the earlier opening', () => {
  const reopened = CONNECTION_START.replace('/v4/messages/en_US', '/v4/other').replace(
    '18:22:27.805',
    '18:22:27.810',
  );
  const entries = iosRecoveryDump([CONNECTION_START, reopened, OPENING_SUMMARY]).entries;
  const byUrl = new Map(entries.map((entry) => [entry.url, entry]));

  assert.equal(entries.length, 2);
  assert.equal(byUrl.get('http://localhost:3040/v4/messages/en_US')?.status, undefined);
  assert.equal(byUrl.get('http://localhost:3040/v4/other')?.status, 200);
});

test('a summary outcome replaces a status-like query value on its opening', () => {
  const opening = CONNECTION_START.replace('/v4/messages/en_US', '/v4/items?status=404');
  const [entry] = iosRecoveryDump([opening, OPENING_SUMMARY]).entries;

  assert.equal(entry?.status, 200);
  assert.equal(entry?.durationMs, 11);
});

test('a task that opened its own connection is read from its URL-bearing line only', () => {
  const dump = iosDump([CONNECTION_START, OPENING_SUMMARY]);

  assert.deepEqual(
    dump.entries.map((entry) => entry.url),
    ['http://localhost:3040/v4/messages/en_US'],
  );
  assert.equal(dump.entries[0]?.pathUnavailable, undefined);
});

test('a reused request whose connection is outside the scanned window is not invented', () => {
  const dump = iosDump([REUSED_SUMMARY]);

  assert.deepEqual(dump.entries, []);
});

test('a recycled connection number resolves to the origin most recently opened for it', () => {
  const laterStart = CONNECTION_START.replace(
    'url: http://localhost:3040/v4/messages/en_US',
    'url: https://api.example.test/v1/session',
  );
  const dump = iosDump([CONNECTION_START, laterStart, REUSED_SUMMARY]);

  assert.equal(
    dump.entries.find((entry) => entry.pathUnavailable)?.url,
    'https://api.example.test',
  );
});

// The second opening's URL is masked whole: the opening still happened, so it stays in the
// index as the boundary the reused task resolves against. Falling back across it to the earlier
// localhost opening would name an origin the task never contacted.
test('a masked opening ends the connection search a reused task resolves against', () => {
  const maskedOpening = CONNECTION_START.replace(
    'url: http://localhost:3040/v4/messages/en_US',
    'url: https://api.example.test/v1/session',
  ).replace('18:22:27.805', '18:22:27.810');
  const { dump } = readRecentNetworkTrafficFromText(
    `${[CONNECTION_START, maskedOpening, REUSED_SUMMARY].join('\n')}\n`,
    {
      path: 'app.log',
      exists: true,
      backend: 'ios-simulator',
      redactPatterns: [/^https:\/\/api\.example\.test\/v1\/session$/g],
    },
  );

  assert.equal(
    dump.entries.find((entry) => entry.pathUnavailable),
    undefined,
  );
  assert.equal(dump.unnamedRequests, 1);
  // Only the opening line's own entry remains; the reused task surfaces nowhere, so it cannot
  // carry the earlier opening's origin.
  assert.equal(dump.entries.length, 1);
});

// The rule consumes the `url:` label together with the URL, so the rendered record no longer
// reads as an opening by its URL. The openings owner works from the physical records before any
// rendering: the masked opening stays the boundary the reused task resolves against, and the
// task summary's outcome belongs to it — not to the earlier localhost entry.
test('a masked opening stays the boundary and the outcome owner both indexes use', () => {
  const maskedOpening = CONNECTION_START.replace(
    'url: http://localhost:3040/v4/messages/en_US',
    'url: https://private.test/v1/session',
  ).replace('18:22:27.805', '18:22:27.810');
  const { dump } = readRecentNetworkTrafficFromText(
    `${[CONNECTION_START, maskedOpening, OPENING_SUMMARY, REUSED_SUMMARY].join('\n')}\n`,
    {
      path: 'app.log',
      exists: true,
      backend: 'ios-simulator',
      joinCfNetworkOutcomes: true,
      redactPatterns: [/url: https:\/\/private\.test\/\S+/g],
    },
  );

  const opening = dump.entries.find(
    (entry) => entry.url === 'http://localhost:3040/v4/messages/en_US',
  );
  assert.ok(opening);
  // The outcome belongs to the masked opening, which shows no entry: the localhost entry keeps
  // no status, and the reused task resolves to no origin instead of the stale localhost one.
  assert.equal(opening.status, undefined);
  assert.equal(
    dump.entries.find((entry) => entry.pathUnavailable),
    undefined,
  );
  assert.equal(dump.unnamedRequests, 1);
});

test('a reused request that never got a status drops the CFNetwork sentinel', () => {
  const failure = REUSED_SUMMARY.replace(
    'summary for task success',
    'summary for task failure',
  ).replace('response_status=200', 'response_status=-1');
  const dump = iosDump([CONNECTION_START, failure]);
  const reused = dump.entries.find((entry) => entry.pathUnavailable);

  assert.equal(reused?.url, 'http://localhost:3040');
  assert.equal(reused?.status, undefined);
});

test('android dumps do not pay for CFNetwork correlation', () => {
  const lines = `${[CONNECTION_START, REUSED_SUMMARY].join('\n')}\n`;
  assert.equal(iosDump([CONNECTION_START, REUSED_SUMMARY]).entries.length, 2);

  const { dump } = readRecentNetworkTrafficFromText(lines, {
    path: 'app.log',
    exists: true,
    backend: 'android',
  });

  assert.deepEqual(
    dump.entries.map((entry) => entry.url),
    ['http://localhost:3040/v4/messages/en_US'],
  );
  assert.equal(dump.unnamedRequests, 0);
});

test('a reused request whose connection opened before the window is counted, not dropped', () => {
  const dump = iosDump([REUSED_SUMMARY]);

  assert.deepEqual(dump.entries, []);
  assert.equal(dump.unnamedRequests, 1);
});

test('a resolved reused request is named, not counted as unnamed', () => {
  const dump = iosDump([CONNECTION_START, OPENING_SUMMARY, REUSED_SUMMARY]);

  assert.equal(dump.unnamedRequests, 0);
  assert.equal(dump.entries.filter((entry) => entry.pathUnavailable).length, 1);
});

function withProcess(line: string, process: string): string {
  const swapped = line.replace(/spicygolf\[\d+:[0-9a-f]+\]/, process);
  if (swapped === line) throw new Error('fixture process token not found');
  return swapped;
}

test('a recycled connection number does not inherit the origin of a previous process', () => {
  const relaunchedSummary = REUSED_SUMMARY.replace(
    'spicygolf[33656:4505ae4]',
    'spicygolf[40001:4505ae4]',
  );
  const dump = iosDump([CONNECTION_START, relaunchedSummary]);

  assert.deepEqual(
    dump.entries.filter((entry) => entry.pathUnavailable),
    [],
  );
  assert.equal(dump.unnamedRequests, 1);
});

test('a connection number is resolved within the process that opened it', () => {
  const otherProcessStart = withProcess(CONNECTION_START, 'otherapp[40001:4505afd]').replace(
    'url: http://localhost:3040/v4/messages/en_US',
    'url: https://wrong.example.test/x',
  );
  const dump = iosDump([otherProcessStart, CONNECTION_START, REUSED_SUMMARY]);

  assert.equal(dump.entries.find((entry) => entry.pathUnavailable)?.url, 'http://localhost:3040');
});

test('a line with no readable process identity leaves its traffic unnamed', () => {
  const dump = iosDump([
    CONNECTION_START.replace('spicygolf[33656:4505afd]', 'spicygolf'),
    REUSED_SUMMARY.replace('spicygolf[33656:4505ae4]', 'spicygolf'),
  ]);

  assert.deepEqual(
    dump.entries.filter((entry) => entry.pathUnavailable),
    [],
  );
  assert.equal(dump.unnamedRequests, 1);
});

test('a URL whose path ends in punctuation is not truncated into a different endpoint', () => {
  const dump = iosDump([
    '2026-09-09 18:22:27.805 Df app[1:2] [com.example:Default] GET https://example.test/release. status=200',
  ]);

  assert.equal(dump.entries[0]?.url, 'https://example.test/release.');
});

test('a delimited url: field drops the separator the format put after it', () => {
  const dump = iosDump([CONNECTION_START]);

  assert.equal(dump.entries[0]?.url, 'http://localhost:3040/v4/messages/en_US');
});

// A second reused request on the same connection, distinct from REUSED_SUMMARY.
const SECOND_REUSED_SUMMARY = REUSED_SUMMARY.replace(
  'Task <2FAEF670-BB27-42A4-ACDD-6B6DF7D11510>.<2>',
  'Task <9C1D77B4-0E52-4A18-9D31-7F0A2B4C6E88>.<3>',
);

test('two windows over disjoint unnamed traffic report both requests, not the larger count', () => {
  const appLog = iosScan([REUSED_SUMMARY]);
  const recovery = iosScan([SECOND_REUSED_SUMMARY]);

  const merged = mergeNetworkScans(recovery, appLog, 200);

  assert.equal(merged.dump.unnamedRequests, 2);
});

test('two windows over the same unnamed request report it once', () => {
  const appLog = iosScan([REUSED_SUMMARY, SECOND_REUSED_SUMMARY]);
  const recovery = iosScan([SECOND_REUSED_SUMMARY]);

  const merged = mergeNetworkScans(recovery, appLog, 200);

  assert.equal(merged.dump.unnamedRequests, 2);
});

test('a request one window named is not still counted as unnamed from the other', () => {
  const appLog = iosScan([REUSED_SUMMARY]);
  const recovery = iosScan([CONNECTION_START, REUSED_SUMMARY]);

  assert.equal(appLog.dump.unnamedRequests, 1);
  assert.equal(recovery.dump.unnamedRequests, 0);

  const merged = mergeNetworkScans(recovery, appLog, 200);

  assert.equal(merged.dump.unnamedRequests, 0);
  assert.equal(merged.dump.entries.filter((entry) => entry.pathUnavailable).length, 1);
});
