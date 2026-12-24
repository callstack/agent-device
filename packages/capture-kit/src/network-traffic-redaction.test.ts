import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import {
  mergeNetworkScans,
  readNetworkScan,
  readRecentNetworkTrafficFromText,
} from './network-traffic.ts';
import { appLogRedactionIncompleteError } from './capture-admission/app-log-files.ts';

const OPTIONS = { path: 'app.log', exists: true } as const;

// The writer's record redaction sees the escaped spelling and matches nothing, while the decoded
// url meets the rule: the shown field carries the mask and the record's raw is masked whole.
test('a secret that matches only after decoding is masked before truncation', async () => {
  const line = String.raw`GET https://api.example.test/x {"url":"https://api.example.test/items?token\u003dABC"}`;
  const { dump } = await readNetworkScan(`${line}\n`, OPTIONS, [/token=\w+/gi]);

  assert.equal(dump.entries.length, 1);
  const entry = dump.entries[0];
  assert.match(entry?.url ?? '', /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(dump), /ABC|token=/);
  assert.equal(entry?.raw, '[REDACTED]');
});

// A rule anchored to a shown number meets the value the projection emits, not the line around
// it: the number is withheld and the record's raw is masked.
test('a rule anchored to the emitted status withholds the number and masks raw', async () => {
  const { dump } = await readNetworkScan('GET https://example.test/x status=503\n', OPTIONS, [
    /^503$/g,
  ]);

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.status, undefined);
  assert.equal(dump.entries[0]?.raw, '[REDACTED]');
});

test('a rule anchored to the decoded body value masks what the projection shows', async () => {
  const { dump } = await readNetworkScan(
    'POST https://example.test {"requestBody":"PREFIXPRIVATE"}\n',
    { ...OPTIONS, include: 'all' },
    [/^PREFIXPRIVATE$/g],
  );

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]');
  assert.equal(dump.entries[0]?.raw, '[REDACTED]');
});

// The Android enrichment reads the window's records, so a rule protecting a neighbor's packet id
// withholds the value the enriched entry would carry.
test('a rule meeting a neighbor packet id masks the enriched value', async () => {
  const { dump } = await readNetworkScan(
    'GET https://example.test/x status=200\nOkHttp: packet id 12345 completed\n',
    { ...OPTIONS, backend: 'android' },
    [/^12345$/g],
  );

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.packetId, '[REDACTED]');
  assert.equal(dump.entries[0]?.raw, '[REDACTED]');
});

// The connection index reads the opening URL whatever scheme it carries; a rule protecting it
// masks the opening's raw and keeps the protected origin unavailable to the tasks that reuse it.
test('a protected CFNetwork opening URL suppresses the borrowed origin', async () => {
  const lines = [
    'App[42:a] [C9 url: wss://private.test/socket, tcp] {"method":"GET","url":"https://public.test/x"}',
    'App[42:a] [com.apple.CFNetwork:Summary] Task <2FAEF670-BB27-42A4-ACDD-6B6DF7D11510>.<2> summary for task success {transaction_duration_ms=1, response_status=200, connection=9, reused=1}',
  ].join('\n');
  const { dump } = await readNetworkScan(`${lines}\n`, { ...OPTIONS, backend: 'ios-simulator' }, [
    /^wss:\/\/private\.test\/socket$/g,
  ]);

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.url, 'https://public.test/x');
  assert.equal(dump.entries[0]?.raw, '[REDACTED]');
  assert.equal(dump.unnamedRequests, 1);
  assert.doesNotMatch(JSON.stringify(dump), /private\.test/);
});

test('no configured rules read the window exactly as it arrived', async () => {
  const content = 'GET https://example.test/x status=200\n';
  const scanned = await readNetworkScan(content, OPTIONS, []);
  assert.deepEqual(scanned.dump, readRecentNetworkTrafficFromText(content, OPTIONS).dump);
});

// A rule anchored to one decoded string inside the structured value meets the leaf itself: the
// whole-field check cannot, so the containing field and the raw mask.
test('a rule meeting a decoded header leaf masks the containing field', async () => {
  const line = String.raw`GET https://example.test/x {"headers":{"Authorization":"Bearer\u0020ABC"}}`;
  const { dump } = await readNetworkScan(`${line}\n`, { ...OPTIONS, include: 'all' }, [
    /^Bearer ABC$/g,
  ]);

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.headers, '[REDACTED]');
  assert.equal(dump.entries[0]?.raw, '[REDACTED]');
});

// A rule whose replacement equals the text still matched: the raw masks from the flag, not from
// a changed output.
test('a match whose replacement equals the shown text still masks raw', async () => {
  const { dump } = await readNetworkScan(
    'POST https://example.test {"requestBody":"[REDACTED]"}\n',
    { ...OPTIONS, include: 'all' },
    [/^\[.*\]$/g],
  );

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.raw, '[REDACTED]');
});

// Display masking can collapse two distinct records onto one shown shape; the scan-private
// identity keeps them distinct for the merge.
test('the merge keeps two records that display-mask onto the same shape', async () => {
  const patterns = [/^GET$/g];
  const first = await readNetworkScan(
    'GET https://example.test/a status=200 packet id 111\n',
    {
      ...OPTIONS,
      backend: 'android',
    },
    patterns,
  );
  const second = await readNetworkScan(
    'GET https://example.test/a status=200 packet id 222\n',
    {
      ...OPTIONS,
      backend: 'android',
    },
    patterns,
  );

  const merged = mergeNetworkScans(first, second);
  assert.equal(merged.dump.entries.length, 2);
});

// Suppression runs after the rules answer, so the entry limit counts survivors: the public
// request behind a suppressed borrowed origin still fills the dump.
test('a suppressed borrowed origin does not use up the entry limit', async () => {
  const lines = [
    'App[42:a] [C9 url: wss://private.test/socket, tcp] {"method":"GET","url":"https://public.test/x"}',
    'App[42:a] [com.apple.CFNetwork:Summary] Task <2FAEF670-BB27-42A4-ACDD-6B6DF7D11510>.<2> summary for task success {transaction_duration_ms=1, response_status=200, connection=9, reused=1}',
  ].join('\n');
  const { dump } = await readNetworkScan(
    `${lines}\n`,
    { ...OPTIONS, backend: 'ios-simulator', maxEntries: 1 },
    [/^wss:\/\/private\.test\/socket$/g],
  );

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.url, 'https://public.test/x');
});

// The serialization shows a value at any depth, so a leaf past the walk's bound is not skipped:
// the containing field and the raw fail closed.
test('a header leaf past the depth cap fails the field closed', async () => {
  const line =
    'GET https://x/y {"headers":{"a":{"b":{"c":{"d":{"e":{"f":{"g":{"h":"Bearer ABC"}}}}}}}}}';
  const { dump } = await readNetworkScan(`${line}\n`, { ...OPTIONS, include: 'all' }, [
    /^Bearer ABC$/g,
  ]);

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.headers, '[REDACTED]');
  assert.equal(dump.entries[0]?.raw, '[REDACTED]');
});

test('an array body leaf past the depth cap fails the field closed', async () => {
  const line = 'POST https://x/ {"requestBody":[[[[[[[["Bearer ABC"]]]]]]]]}';
  const { dump } = await readNetworkScan(`${line}\n`, { ...OPTIONS, include: 'all' }, [
    /^Bearer ABC$/g,
  ]);

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]');
  assert.equal(dump.entries[0]?.raw, '[REDACTED]');
});

// An empty leaf meets the rules like any other shown string: the empty-matching rule masks the
// field, and a rule that matches nothing leaves the shown headers standing.
test('an empty string leaf meets the rules like any other', async () => {
  const line = 'GET https://x/ {"headers":{"X-Empty":""}}';
  const matched = await readNetworkScan(`${line}\n`, { ...OPTIONS, include: 'headers' }, [/^$/g]);

  assert.equal(matched.dump.entries.length, 1);
  assert.equal(matched.dump.entries[0]?.headers, '[REDACTED]');
  assert.equal(matched.dump.entries[0]?.raw, '[REDACTED]');

  const plain = await readNetworkScan(`${line}\n`, { ...OPTIONS, include: 'headers' }, [
    /token=\w+/g,
  ]);
  assert.equal(plain.dump.entries[0]?.headers, '{"X-Empty":""}');
});

// A leaf match belongs to the value the reader selected: the unshown alias holds no shown
// string, and its match must not erase the field the dump actually carries.
test('a leaf match belongs to the reader-selected value only', async () => {
  const line = 'POST https://x/ {"requestBody":"public","body":{"note":"PRIVATE"}}';
  const { dump } = await readNetworkScan(`${line}\n`, { ...OPTIONS, include: 'all' }, [
    /^PRIVATE$/g,
  ]);

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.requestBody, 'public');
});

// The field's own serialization matches a second rule and comes back partly redacted; that
// result must not overwrite the whole-field mask a matched leaf won, re-exposing the leaf.
test('a matched body leaf masks the field past its own serialization result', async () => {
  const line = String.raw`POST https://x/ {"requestBody":{"pw":"hunter2","next":"https://x/?token\u003dABC"}}`;
  const { dump } = await readNetworkScan(`${line}\n`, { ...OPTIONS, include: 'body' }, [
    /^hunter2$/g,
    /token=\w+/g,
  ]);

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(dump), /hunter2/);
});

test('a depth-capped body leaf masks the field past its own serialization result', async () => {
  const line = String.raw`POST https://x/ {"requestBody":{"next":"https://x/?token\u003dABC","a":{"b":{"c":{"d":{"e":{"f":{"g":{"h":"deep"}}}}}}}}}`;
  // The rule meets the field's serialization only: the decoded leaf lacks the key and the raw
  // carries the escaped equals, so the whole-field mask can only come from the depth cap.
  const { dump } = await readNetworkScan(`${line}\n`, { ...OPTIONS, include: 'body' }, [
    /"next":"https:\/\/x\/\?token=ABC"/g,
  ]);

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.requestBody, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(dump), /deep/);
});

// Real iOS simulator lines: the reused summary names the task the opening line's connection
// serves. A rule matching the synthesized task ID masks the shown packetId, while the merge's
// named/unnamed reconciliation stays on the original ID.
const CONNECTION_START =
  '2026-09-09 18:22:27.805 Df app[1:2] [com.apple.network:connection] [C9 EA66F890 Hostname#c6f77afc:3040 tcp, url: http://localhost:3040/v4/messages/en_US, definite] start';
const REUSED_SUMMARY =
  '2026-09-09 18:22:28.167 Df app[1:2] [com.apple.CFNetwork:Summary] Task <2FAEF670>.<2> summary for task success {transaction_duration_ms=1, response_status=200, connection=9, reused=1, request_bytes=236, response_bytes=624}';

test('a masked CFNetwork task ID keeps the merge reconciliation on the original', async () => {
  const patterns = [/^app\[1\]#2FAEF670\.2$/g];
  const history = await readNetworkScan(
    `${[CONNECTION_START, REUSED_SUMMARY].join('\n')}\n`,
    { ...OPTIONS, backend: 'ios-simulator' },
    patterns,
  );
  const live = await readNetworkScan(
    `${REUSED_SUMMARY}\n`,
    {
      ...OPTIONS,
      backend: 'ios-simulator',
    },
    patterns,
  );

  const merged = mergeNetworkScans(history, live);
  assert.equal(merged.dump.entries.length, 2);
  assert.equal(merged.dump.entries[0]?.packetId, '[REDACTED]');
  assert.equal(merged.dump.unnamedRequests, 0);
});

// A full window of LF-terminated records ends its text with a newline: the synthetic trailing
// split element must not consume the line budget or displace the window's first record.
test('the line budget keeps the first record of a full terminated window', async () => {
  const lines = Array.from({ length: 4000 }, (_, index) =>
    index === 0 ? 'GET https://first.example.test status=200' : `filler ${index}`,
  );
  const { dump } = await readNetworkScan(
    `${lines.join('\n')}\n`,
    {
      ...OPTIONS,
      maxScanLines: 4000,
    },
    [],
  );

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.url, 'https://first.example.test');
});

// A window whose redaction cannot finish is refused with the typed error at either check: the
// window batch itself, or the shown values meeting the rules — and a short answer is refused
// like a failed batch: never shown as a dump the rules did not finish protecting. The queued
// answers simulate the unfinished batch; nothing stalls.
test('a window whose redaction cannot finish is refused at either check', async () => {
  const content = 'GET https://example.test/x status=200\n';
  const refusedAsIncomplete = (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(
      (error as { details?: { reason?: string } }).details?.reason,
      appLogRedactionIncompleteError().details?.reason,
    );
    return true;
  };
  const bounded = await import('./bounded-redaction.ts');
  const redact = vi.spyOn(bounded, 'redactAppLogTextsBounded');
  try {
    // The window batch itself fails: the scan refuses before a single line is read.
    redact.mockResolvedValueOnce(undefined);
    await assert.rejects(readNetworkScan(content, OPTIONS, [/status=\d+/g]), refusedAsIncomplete);
    // The window passes; the shown-value check fails.
    redact.mockResolvedValueOnce([{ text: content, matched: false }]);
    redact.mockResolvedValueOnce(undefined);
    await assert.rejects(readNetworkScan(content, OPTIONS, [/status=\d+/g]), refusedAsIncomplete);
    // A short answer — fewer results than jobs — is refused like a failed batch.
    redact.mockResolvedValueOnce([{ text: content, matched: false }]);
    redact.mockResolvedValueOnce([
      { text: 'GET https://example.test/x status=200', matched: false },
    ]);
    await assert.rejects(readNetworkScan(content, OPTIONS, [/status=\d+/g]), refusedAsIncomplete);
    // The job counts pin each refusal to its check: the window as one job, then the record's
    // raw, method, url, and status.
    assert.deepEqual(
      redact.mock.calls.map(([jobs]) => jobs.length),
      [1, 1, 4, 1, 4],
    );
  } finally {
    redact.mockRestore();
  }
});

// A large ordinary window bounds the shown-value work at the entry limit: the newest records
// meet the rules, not every line of the window.
test('a large ordinary window checks only the kept entries shown values', async () => {
  const content = Array.from(
    { length: 400 },
    (_, index) => `GET https://example.test/${index} status=200\n`,
  ).join('');
  const bounded = await import('./bounded-redaction.ts');
  const redact = vi.spyOn(bounded, 'redactAppLogTextsBounded');
  try {
    const { dump } = await readNetworkScan(content, { ...OPTIONS, maxEntries: 25 }, [/token=\w+/g]);
    assert.equal(dump.entries.length, 25);
    const [windowCall, shownCall] = redact.mock.calls;
    assert.equal(windowCall?.[0].length, 1, 'the window meets the rules as one job');
    assert.equal(
      shownCall?.[0].length,
      100,
      'the 25 kept records meet the rules: raw, method, url, and status',
    );
  } finally {
    redact.mockRestore();
  }
});

// The parse bound stops rebuilding entries once the kept ones can no longer be pushed out, but
// an older opening still meets the rules: it suppresses the borrowers it named, past the bound
// or within it, and every such borrower stays counted as unnamed.
test('an older opening past the parse bound still suppresses its borrowers', async () => {
  const lines = [
    'App[42:a] [C9 url: wss://private.test/socket, tcp]',
    'App[42:a] [com.apple.CFNetwork:Summary] Task <9C1D77B4-0E52-4A18-9D31-7F0A2B4C6E88>.<3> summary for task success {transaction_duration_ms=1, response_status=200, connection=9, reused=1}',
    'GET https://filler1.example.test status=200',
    'GET https://filler2.example.test status=200',
    'GET https://filler3.example.test status=200',
    'App[42:a] [com.apple.CFNetwork:Summary] Task <2FAEF670-BB27-42A4-ACDD-6B6DF7D11510>.<2> summary for task success {transaction_duration_ms=1, response_status=200, connection=9, reused=1}',
  ].join('\n');
  const { dump } = await readNetworkScan(
    `${lines}\n`,
    {
      ...OPTIONS,
      backend: 'ios-simulator',
      maxEntries: 2,
    },
    [/^wss:\/\/private\.test\/socket$/g],
  );

  assert.equal(dump.entries.length, 2);
  assert.deepEqual(
    dump.entries.map((entry) => entry.url),
    ['https://filler3.example.test', 'https://filler2.example.test'],
  );
  // The newest borrower sits within the bound; the older one sits past it — both masked origins
  // keep their tasks counted as unnamed.
  assert.equal(dump.unnamedRequests, 2);
  assert.doesNotMatch(JSON.stringify(dump), /private\.test/);
});
