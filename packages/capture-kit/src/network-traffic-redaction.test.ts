import assert from 'node:assert/strict';
import { test } from 'vitest';
import { readRedactedAppLogScan } from './capture-admission/app-log-scan.ts';
import { appLogRedactionIncompleteError } from './capture-admission/app-log-files.ts';
import { readRecentNetworkTrafficFromText } from './network-traffic.ts';

const OPTIONS = { path: 'app.log', exists: true } as const;

// The writer's record redaction sees the escaped spelling and matches nothing, while the decoded
// url meets the rule: the shown field carries the mask and the record's raw is masked whole.
test('a secret that matches only after decoding is masked before truncation', async () => {
  const line = String.raw`GET https://api.example.test/x {"url":"https://api.example.test/items?token\u003dABC"}`;
  const { dump } = await readRedactedAppLogScan(`${line}\n`, OPTIONS, [/token=\w+/gi]);

  assert.equal(dump.entries.length, 1);
  const entry = dump.entries[0];
  assert.match(entry?.url ?? '', /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(dump), /ABC|token=/);
  assert.equal(entry?.raw, '[REDACTED]');
});

// A rule anchored to a shown number meets the value the projection emits, not the line around
// it: the number is withheld and the record's raw is masked.
test('a rule anchored to the emitted status withholds the number and masks raw', async () => {
  const { dump } = await readRedactedAppLogScan(
    'GET https://example.test/x status=503\n',
    OPTIONS,
    [/^503$/g],
  );

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.status, undefined);
  assert.equal(dump.entries[0]?.raw, '[REDACTED]');
});

test('a rule anchored to the decoded body value masks what the projection shows', async () => {
  const { dump } = await readRedactedAppLogScan(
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
  const { dump } = await readRedactedAppLogScan(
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
  const { dump } = await readRedactedAppLogScan(
    `${lines}\n`,
    { ...OPTIONS, backend: 'ios-simulator' },
    [/^wss:\/\/private\.test\/socket$/g],
  );

  assert.equal(dump.entries.length, 1);
  assert.equal(dump.entries[0]?.url, 'https://public.test/x');
  assert.equal(dump.entries[0]?.raw, '[REDACTED]');
  assert.equal(dump.unnamedRequests, 1);
  assert.doesNotMatch(JSON.stringify(dump), /private\.test/);
});

test('no configured rules read the window exactly as it arrived', async () => {
  const content = 'GET https://example.test/x status=200\n';
  const scanned = await readRedactedAppLogScan(content, OPTIONS, []);
  assert.deepEqual(scanned.dump, readRecentNetworkTrafficFromText(content, OPTIONS).dump);
});

// A pathological pattern overruns the deadline at the scan boundary too: the window is refused
// with the typed error, never shown as a dump the rules did not finish protecting.
test('a window whose redaction cannot finish is refused', async () => {
  await assert.rejects(
    readRedactedAppLogScan(`${'a'.repeat(40)}?\nGET https://example.test/x\n`, OPTIONS, [
      /(a+)+?!/g,
    ]),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        (error as { details?: { reason?: string } }).details?.reason,
        appLogRedactionIncompleteError().details?.reason,
      );
      return true;
    },
  );
});
