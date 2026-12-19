import assert from 'node:assert/strict';
import { test } from 'vitest';
import { redactDiagnosticData, redactEscapedText } from './redaction.ts';

test('a zero-length-only rule allocates no masks and leaves the text unchanged', () => {
  // `\\d*` matches only the empty string in digit-free text; it must not flood with markers.
  const text = 'order shipped';
  assert.equal(redactEscapedText(text, [/\d*/g]), text);
});

test('a rule that also matches empty still redacts its nonempty matches', () => {
  // `\\d*` matches both the empty string and the digits; only the nonempty matches redact.
  assert.equal(redactEscapedText('order 42 shipped', [/\d*/g]), 'order [REDACTED] shipped');
});

test('a mixed rule redacts its nonempty match only in the decoded escape layer', () => {
  // `secret` appears only after the escapes decode; the rule's `\\b` zero-width matches add no masks.
  const text = String.raw`token\u003ds\u0065cret`;
  assert.equal(redactEscapedText(text, [/(?:secret|\b)/g]), String.raw`token\u003d[REDACTED]`);
});

test('stderr retains nested command failure details beyond 400 characters', () => {
  const stderr = `Launch request denied\n${'Context line\n'.repeat(50)}Underlying reason: device locked`;
  assert.equal(redactDiagnosticData({ stderr }).stderr, stderr);
});

test('stderr preserves its head and tail within an 8192-character budget', () => {
  const stderr = `Launch request denied\n${'x'.repeat(9000)}\nUnderlying reason: device locked`;
  const result = redactDiagnosticData({ stderr });
  assert.equal(result.stderr.length, 8192);
  assert.ok(result.stderr.startsWith('Launch request denied\n'));
  assert.ok(result.stderr.endsWith('\nUnderlying reason: device locked'));
  assert.match(result.stderr, /<truncated>/);
  assert.deepEqual(redactDiagnosticData(result), result);
});

test('stderr at the budget is preserved without truncation', () => {
  const stderr = 'x'.repeat(8192);
  assert.equal(redactDiagnosticData({ stderr }).stderr, stderr);
});

test('expanded stderr redacts secrets before retaining its head and tail', () => {
  const stderr = [
    'Launch request denied token=head-secret',
    'x'.repeat(500),
    'password=middle-secret',
    'x'.repeat(9000),
    'Underlying reason: bearer tail-secret',
    'https://user:pass@example.com/error?token=query-secret',
  ].join('\n');
  const result = redactDiagnosticData({ nested: { stderr }, apiKey: 'field-secret' });
  assert.equal(result.apiKey, '[REDACTED]');
  assert.ok(result.nested.stderr.startsWith('Launch request denied token=[REDACTED]'));
  assert.ok(result.nested.stderr.includes('Underlying reason: [REDACTED]'));
  assert.ok(result.nested.stderr.endsWith('https://REDACTED:REDACTED@example.com/error?REDACTED'));
  assert.doesNotMatch(result.nested.stderr, /head-secret|middle-secret|tail-secret|query-secret/);
});

test('hint keeps tool-authored recovery guidance past the 400-character cap', () => {
  const serial = `No device matched serial ${'s'.repeat(120)}; pass --serial with the id devices prints.`;
  const provider = `A device provider is active in this daemon (${'p'.repeat(
    120,
  )}); its inventory can shadow locally attached devices.`;
  const runtime = `daemon pid 4242 started 2026-09-04T00:00:00.000Z (3 min ago); restart it with agent-device daemon stop.`;
  const hint = [serial, provider, runtime].join('\n');
  assert.ok(hint.length > 400);

  const result = redactDiagnosticData({ hint }).hint;
  assert.equal(result, hint);
  assert.doesNotMatch(result, /<truncated>/);
});

test('a hint past the diagnostic budget is truncated instead of passing through unbounded', () => {
  const hint = `Recovery step\n${'x'.repeat(9000)}`;
  const result = redactDiagnosticData({ hint }).hint;

  assert.equal(result.length, 8192);
  assert.ok(result.startsWith('Recovery step\n'));
  assert.ok(result.endsWith('...<truncated>'));
});

test('hint keeps secret and URL scrubbing while skipping the length cut', () => {
  const hint = `${'h'.repeat(
    401,
  )} apiKey=sk-live-secret-1234 https://example.com/reset?token=query-secret`;
  const result = redactDiagnosticData({ hint }).hint;

  assert.ok(result.length > 400);
  assert.doesNotMatch(result, /<truncated>|sk-live-secret|query-secret/);
  assert.match(result, /apiKey=\[REDACTED\]/);
});

test('other diagnostic strings retain the 400-character limit', () => {
  const result = redactDiagnosticData({ message: 'm'.repeat(500), stdout: 'o'.repeat(500) });
  assert.equal(result.message.length, 400);
  assert.equal(result.stdout.length, 400);
  assert.ok(result.message.endsWith('...<truncated>'));
  assert.ok(result.stdout.endsWith('...<truncated>'));
});

test('a diamond chain redacts each shared node once, not once per path', () => {
  // 40 levels where both keys of a level point at the next one: 2^40 paths to the leaf.
  let reads = 0;
  const leaf = new Proxy(
    { token: 'leaf-secret', note: 'leaf' },
    {
      ownKeys(target) {
        reads += 1;
        return Reflect.ownKeys(target);
      },
    },
  );
  let counted: Record<string, unknown> = leaf;
  for (let depth = 0; depth < 40; depth += 1) counted = { left: counted, right: counted };

  const result = redactDiagnosticData({ root: counted }) as { root: Record<string, unknown> };
  let node = result.root;
  for (let depth = 0; depth < 40; depth += 1) {
    assert.equal(node.left, node.right);
    node = node.left as Record<string, unknown>;
  }
  assert.deepEqual(node, { token: '[REDACTED]', note: 'leaf' });
  assert.equal(reads, 1);
});
